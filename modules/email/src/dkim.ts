// SPDX-License-Identifier: AGPL-3.0-only
// The material a new sender domain needs (email plan docs/plan/email.md section 3.4): the proof-of-control token and, for plain SMTP where Ludy
// signs, a DKIM key pair. The API makes it (the private half is sealed by the credential broker before any command sees it, ADR-0025); a
// command never makes a key, it stores what it is given. 2048-bit RSA, as the large mailbox providers ask for.
import { generateKeyPair, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const generate = promisify(generateKeyPair);

export interface NewDomainMaterial {
  verifyToken: string;
  dkimSelector: string;
  // The public key as base64 of its DER SubjectPublicKeyInfo: what follows p= in the DKIM record.
  dkimPublicKey: string;
  // The private key as PKCS8 PEM, to be sealed by the caller and then dropped.
  privateKeyPem: string;
}

// The selector names the month the key was made (`ludy202611`), so a later rotation publishes beside the old key under a new name.
export const selectorFor = (now: Date): string => `ludy${now.toISOString().slice(0, 7).replace('-', '')}`;

export async function newDomainMaterial(now: Date = new Date()): Promise<NewDomainMaterial> {
  const { publicKey, privateKey } = await generate('rsa', { modulusLength: 2048 });
  return {
    verifyToken: randomBytes(16).toString('hex'),
    dkimSelector: selectorFor(now),
    dkimPublicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
