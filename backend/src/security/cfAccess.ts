import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { AppError } from "../errors.js";

/**
 * Validates Cloudflare Access application tokens (Cf-Access-Jwt-Assertion).
 *
 * This is an *edge* gate only: a valid Access token proves the request came
 * through Cloudflare Access, and nothing about Synology. Synology sign-in is
 * always required separately.
 */
export class CfAccessVerifier {
  private readonly jwks: JWTVerifyGetKey;
  private readonly issuer: string;

  constructor(
    teamDomain: string,
    private readonly audience: string,
    jwks?: JWTVerifyGetKey,
  ) {
    const host = teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    this.issuer = `https://${host}`;
    this.jwks = jwks ?? createRemoteJWKSet(new URL(`${this.issuer}/cdn-cgi/access/certs`), { cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
  }

  /** Returns the Access identity (email or common name for service tokens). */
  async verify(token: string | undefined): Promise<string> {
    if (!token) throw new AppError("ACCESS_DENIED_EDGE", "Missing Cloudflare Access token.");
    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ["RS256"],
        clockTolerance: 30,
      });
      const id = (payload.email as string | undefined) ?? (payload.common_name as string | undefined) ?? payload.sub;
      if (!id) throw new Error("token has no subject");
      return id;
    } catch (err) {
      throw new AppError("ACCESS_DENIED_EDGE", "Invalid Cloudflare Access token.", { cause: err });
    }
  }
}
