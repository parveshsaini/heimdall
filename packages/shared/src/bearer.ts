/** Reads the API key from an `Authorization: Bearer <key>` header. */
export function readBearer(authorization = "") {
  return /^Bearer +(\S+)$/i.exec(authorization)?.[1];
}
