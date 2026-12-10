// The JWT secret signs every login token. There is deliberately no fallback:
// a guessable default would let anyone forge a token, so the server refuses to start without it.
const secret = process.env.JWT_SECRET?.trim();

if (!secret) {
  throw new Error("JWT_SECRET is not set. Add it to apps/backend/.env (local) or the host's environment.");
}

export const secretKey: string = secret;
