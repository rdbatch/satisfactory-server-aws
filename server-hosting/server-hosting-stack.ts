import { CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Config } from './config';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3_assets from 'aws-cdk-lib/aws-s3-assets';
import * as lambda_nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import { CfnEIP } from 'aws-cdk-lib/aws-ec2';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as fs from 'fs';

export class ServerHostingStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // prefix for all resources in this stack
    const prefix = Config.prefix;

    //////////////////////////////////////////
    // Configure server, network and security
    //////////////////////////////////////////

    let lookUpOrDefaultVpc = (vpcId: string): ec2.IVpc => {
      // lookup vpc if given
      if (vpcId) {
        return ec2.Vpc.fromLookup(this, `${prefix}Vpc`, {
          vpcId
        })

        // use default vpc otherwise
      } else {
        return ec2.Vpc.fromLookup(this, `${prefix}Vpc`, {
          isDefault: true
        })
      }
    }

    let publicOrLookupSubnet = (subnetId: string, availabilityZone: string): ec2.SubnetSelection => {
      // if subnet id is given select it
      if (subnetId && availabilityZone) {
        return {
          subnets: [
            ec2.Subnet.fromSubnetAttributes(this, `${Config.prefix}ServerSubnet`, {
              availabilityZone,
              subnetId
            })
          ]
        };

        // else use any available public subnet
      } else {
        return { subnetType: ec2.SubnetType.PUBLIC };
      }
    }

    const vpc = lookUpOrDefaultVpc(Config.vpcId);
    const vpcSubnets = publicOrLookupSubnet(Config.subnetId, Config.availabilityZone);

    // configure security group to allow ingress access to game ports
    const securityGroup = new ec2.SecurityGroup(this, `${prefix}ServerSecurityGroup`, {
      vpc,
      description: "Allow Satisfactory client to connect to server",
    })

    securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.udp(7777), "Game port udp")
    securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(7777), "Game port tcp")
    securityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(8888), "Game port tcp")

    const server = new ec2.Instance(this, `${prefix}Server`, {
      // 4 vCPU, 16 GB RAM since we're supporting late stage gameplay
      instanceType: new ec2.InstanceType("m8a.xlarge"),
      // get exact ami from parameter exported by canonical
      // https://discourse.ubuntu.com/t/finding-ubuntu-images-with-the-aws-ssm-parameter-store/15507
      machineImage: ec2.MachineImage.fromSsmParameter("/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"),
      // storage for steam, satisfactory and save files
      blockDevices: [
        {
          deviceName: "/dev/sda1",
          volume: ec2.BlockDeviceVolume.ebs(30, {volumeType: ec2.EbsDeviceVolumeType.GP3})
        }
      ],
      // server needs a public ip to allow connections
      vpcSubnets,
      userDataCausesReplacement: true,
      vpc,
      securityGroup,
    })

    // Add Base SSM Permissions, so we can use AWS Session Manager to connect to our server, rather than external SSH.
    server.role.addManagedPolicy(iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'));

    //////////////////////////////
    // Configure save bucket
    //////////////////////////////

    let findOrCreateBucket = (bucketName: string): s3.IBucket => {
      // if bucket already exists lookup and use the bucket
      if (bucketName) {
        return s3.Bucket.fromBucketName(this, `${prefix}SavesBucket`, bucketName);
        // if bucket does not exist create a new bucket
        // autogenerate name to reduce possibility of conflict
      } else {
        return new s3.Bucket(this, `${prefix}SavesBucket`);
      }
    }

    // allow server to read and write save files to and from save bucket
    const savesBucket = findOrCreateBucket(Config.bucketName);
    savesBucket.grantReadWrite(server.role);

    //////////////////////////////
    // Configure instance startup
    //////////////////////////////

    // add aws cli
    // needed to download install script asset and
    // perform backups to s3
    server.userData.addCommands('sudo apt-get install unzip -y')
    server.userData.addCommands('curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip" && unzip awscliv2.zip && ./aws/install')

    // package startup script and grant read access to server
    const startupScript = new s3_assets.Asset(this, `${Config.prefix}InstallAsset`, {
      path: './server-hosting/scripts/install.sh'
    });
    startupScript.grantRead(server.role);

    // download and execute startup script
    // with save bucket name as argument
    const localPath = server.userData.addS3DownloadCommand({
      bucket: startupScript.bucket,
      bucketKey: startupScript.s3ObjectKey,
    });
    server.userData.addExecuteFileCommand({
      filePath: localPath,
      arguments: `${savesBucket.bucketName}`
    });

    const eip = new CfnEIP(this, 'EIP', {
      domain: 'vpc',
      instanceId: server.instanceId
    })

    new CfnOutput(this, 'ServerIp', {
      value: eip.ref
    })

    //////////////////////////////////////////
    // Claim server and set session password
    //////////////////////////////////////////

    // runs on the instance through SSM State Manager rather than user data, so changing
    // these values does not replace the instance. It runs when the association is created
    // or changed (or when the instance next comes online if it is stopped).
    if (Config.serverAdminPassword) {
      const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
      const configureScript = fs.readFileSync('./server-hosting/scripts/configure-server.py', 'utf8');

      new ssm.CfnAssociation(this, `${prefix}ConfigureServerAssociation`, {
        name: 'AWS-RunShellScript',
        associationName: `${prefix}ConfigureServer`,
        targets: [{ key: 'InstanceIds', values: [server.instanceId] }],
        parameters: {
          executionTimeout: ['1200'],
          commands: [
            `export SF_ADMIN_PASSWORD=${shellQuote(Config.serverAdminPassword)}`,
            `export SF_CLIENT_PASSWORD=${shellQuote(Config.serverClientPassword || '')}`,
            `export SF_SERVER_NAME=${shellQuote(Config.serverName || '')}`,
            `python3 - <<'CONFIGURE_SERVER_EOF'\n${configureScript}\nCONFIGURE_SERVER_EOF`,
          ],
        },
      })
    }

    //////////////////////////////
    // Add api to start server
    //////////////////////////////

    if (Config.restartApi && Config.restartApi === true) {
      const startServerLambda = new lambda_nodejs.NodejsFunction(this, `${Config.prefix}StartServerLambda`, {
        architecture: Architecture.ARM_64,
        runtime: Runtime.NODEJS_24_X,
        entry: './server-hosting/lambda/index.ts',
        description: "Restart game server",
        timeout: Duration.seconds(10),
        environment: {
          INSTANCE_ID: server.instanceId,
          BUCKET_NAME: savesBucket.bucketName
        }
      })

      startServerLambda.addToRolePolicy(new iam.PolicyStatement({
        actions: [
          'ec2:StartInstances',
        ],
        resources: [
          `arn:aws:ec2:*:${this.account}:instance/${server.instanceId}`,
        ]
      }))
      startServerLambda.addToRolePolicy(new iam.PolicyStatement({
        actions: [
          's3:List*',
          's3:Get*'
        ],
        resources: [
          savesBucket.bucketArn,
          savesBucket.bucketArn + "/*"
        ]
      }))

      // optional http basic auth, enabled when both username and password are set.
      // It applies to every route and stage of the api, so it also covers any custom
      // domain mapped to it.
      const authorizer = Config.manageUsername && Config.managePassword
        ? new apigw.TokenAuthorizer(this, `${prefix}StartServerAuthorizer`, {
          handler: new lambda_nodejs.NodejsFunction(this, `${prefix}StartServerAuthorizerLambda`, {
            architecture: Architecture.ARM_64,
            runtime: Runtime.NODEJS_24_X,
            entry: './server-hosting/lambda/authorizer.ts',
            description: "Basic auth for the start server api",
            timeout: Duration.seconds(5),
            environment: {
              BASIC_AUTH_USER: Config.manageUsername,
              BASIC_AUTH_PASSWORD: Config.managePassword,
            }
          }),
          identitySource: apigw.IdentitySource.header('Authorization'),
          resultsCacheTtl: Duration.minutes(5),
        })
        : undefined;

      const api = new apigw.LambdaRestApi(this, `${Config.prefix}StartServerApi`, {
        handler: startServerLambda,
        description: "Trigger lambda function to start server",
        defaultMethodOptions: authorizer ? { authorizer } : undefined,
      })

      if (authorizer) {
        // API Gateway's own 401 response, which (unlike a Lambda response) may carry
        // WWW-Authenticate, so browsers show a username/password prompt
        api.addGatewayResponse(`${prefix}UnauthorizedResponse`, {
          type: apigw.ResponseType.UNAUTHORIZED,
          statusCode: '401',
          responseHeaders: {
            'WWW-Authenticate': `'Basic realm="Satisfactory server", charset="UTF-8"'`,
          },
        })
      }
    }
  }
}
