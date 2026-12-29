import {
  Middleware,
  UnauthorizedError,
  Service,
  ExpressRequest,
  ExpressResponse,
  ExpressNext,
} from "@similie/ellipsies";
import {
  RedisCache,
  verifyTokenValidity,
} from "@similie/hyphen-command-server-types";
import { soon } from "../services/redis-outage";

/**
 * Command Center ends a person's sessions by writing the time, in milliseconds,
 * to this key when their role, active state or password changes. Both services
 * have to use the same Redis database.
 */
const sessionEnded = async (session: {
  uid: string;
  iat: number;
  issued?: number;
}) => {
  const key = `session-valid-after:${session.uid}`;
  const validAfter = Number((await soon(RedisCache.get(key))) ?? 0);
  return (session.issued ?? session.iat * 1000) < validAfter;
};

@Service()
@Middleware({ type: "before" })
export class AuthMiddleware {
  async use(req: ExpressRequest, res: ExpressResponse, next: ExpressNext) {
    const decodedUrl = verifyTokenValidity(req, res);
    const session = res.locals.user;
    const refused =
      !decodedUrl ||
      // Only a session names a person. The key for one firmware download
      // doesn't, and opens nothing else.
      (session.user &&
        (!session.uid ||
          session.user.uid !== session.uid ||
          (await sessionEnded(session))));
    if (refused) {
      console.warn("🚫 Unauthorized access attempt:", req.method, req.url);
      throw new UnauthorizedError("Invalid or missing token");
    }
    console.log("✅ Authorized request:", decodedUrl, req.method, req.url);
    next();
  }
}
