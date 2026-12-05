import { createHash, timingSafeEqual } from "crypto";

// API Gateway token authorizer implementing http basic auth for the start server api.
// A rejected request gets API Gateway's UNAUTHORIZED gateway response, which the stack
// configures with a WWW-Authenticate header so browsers show a login prompt.
// (A WWW-Authenticate header returned by the integration Lambda itself is remapped by
// API Gateway and never reaches the browser, hence the authorizer.)

const basicAuthUser = process.env.BASIC_AUTH_USER || ""
const basicAuthPassword = process.env.BASIC_AUTH_PASSWORD || ""

// compare via fixed-length digests so the check takes constant time
const safeEqual = (a: string, b: string) =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest())

const isAuthorized = (header: string): boolean => {
  if (!basicAuthUser || !basicAuthPassword || !header.startsWith("Basic ")) {
    return false
  }
  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8")
  const separator = decoded.indexOf(":")
  if (separator < 0) {
    return false
  }
  const userOk = safeEqual(decoded.slice(0, separator), basicAuthUser)
  const passwordOk = safeEqual(decoded.slice(separator + 1), basicAuthPassword)
  return userOk && passwordOk
}

exports.handler = async function (event: any) {
  if (!isAuthorized(event.authorizationToken || "")) {
    // this exact message makes API Gateway return its UNAUTHORIZED (401) response
    throw new Error("Unauthorized")
  }

  // allow every method and path of this stage, since results are cached per credentials.
  // methodArn is arn:aws:execute-api:<region>:<account>:<apiId>/<stage>/<method>/<path>
  const [apiArn, stage] = event.methodArn.split("/")
  return {
    principalId: basicAuthUser,
    policyDocument: {
      Version: "2012-10-17",
      Statement: [{
        Action: "execute-api:Invoke",
        Effect: "Allow",
        Resource: `${apiArn}/${stage}/*`,
      }],
    },
  }
}
