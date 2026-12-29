import { createHmac } from "node:crypto";

/**
 * A device works out its Bluetooth code from its private key. A phone does it
 * from this key instead, which can't be turned back into the private one. See
 * docs/bluetooth.md in HyphenOS.
 */
export const pairingKey = (pem: string, identity: string) => {
  // Line endings differ between copies, so only the text between the lines counts.
  const [, body] = /-----BEGIN [^-]*-----([\s\S]*?)-----END /.exec(pem ?? "") ?? [];
  const secret = body?.replace(/[\r\n\t ]/g, "");
  return secret
    ? createHmac("sha256", secret).update(`hyphen-ble-v1:${identity}`).digest("base64")
    : undefined;
};
