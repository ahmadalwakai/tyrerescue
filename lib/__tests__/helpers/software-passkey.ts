// A software passkey for tests: it answers a registration or sign-in request the
// way a native iOS passkey request does, so the server code is exercised with
// the same bytes an iPhone sends. Every part can be overridden, so a test can
// break exactly one thing.
//
// What an iPhone produces (decoded from a real device, see the passkey docs map):
//   - a P-256 key, COSE algorithm ES256 (-7)
//   - attestation format "none" with an empty statement
//   - flags 0x5d on registration (UP, UV, BE, BS, AT), 0x1d on sign-in (UP, UV, BE, BS)
//   - sign counter 0, always
//   - AAGUID fbfc3007-154e-4ecc-8c0b-6e020557d7bd (Apple Passwords)
//   - a 20-byte credential id
//   - clientDataJSON holding only type, challenge and origin ("https://" + RP id)
//   - a DER-encoded ECDSA signature
//   - the user handle given at creation, returned with every sign-in
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { ADMIN_PASSKEY_ORIGIN, ADMIN_PASSKEY_RP_ID } from '../../auth/admin-passkey-config';

export const APPLE_PASSKEY_AAGUID = 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd';

export const PASSKEY_FLAG = {
  userPresent: 0x01,
  userVerified: 0x04,
  backupEligible: 0x08,
  backedUp: 0x10,
  attestedCredentialData: 0x40,
} as const;
export const IOS_REGISTRATION_FLAGS = 0x5d;
export const IOS_ASSERTION_FLAGS = 0x1d;
/** COSE algorithm identifiers. */
export const COSE_ES256 = -7;
export const COSE_RS256 = -257;

export type CborValue = number | string | Uint8Array | Map<number | string, CborValue>;

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  if (length < 0x10000) return Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
  const head = Buffer.alloc(5);
  head[0] = (major << 5) | 26;
  head.writeUInt32BE(length, 1);
  return head;
}

/** The small part of CBOR a WebAuthn response needs: integers, byte and text strings, maps. */
export function encodeCbor(value: CborValue): Buffer {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, text.length), text]);
  }
  if (value instanceof Uint8Array) return Buffer.concat([cborHead(2, value.length), value]);
  return Buffer.concat([cborHead(5, value.size), ...[...value].flatMap(([key, item]) => [encodeCbor(key), encodeCbor(item)])]);
}

export const toBase64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
/** The user handle the server hands out: base64url of the UTF-8 bytes of the user id. */
export const userHandleFor = (userId: string): string => Buffer.from(userId, 'utf8').toString('base64url');
const sha256 = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();

/** A new P-256 private key, for signing with "another" key. */
export function newP256Key(): KeyObject {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
}

/** The body of POST /register/verify, without challengeId. */
export interface SoftwarePasskeyRegistration {
  credentialId: string;
  clientDataJSON: string;
  attestationObject: string;
}

/** The body of POST /login/verify, without challengeId, persistentSession and device. */
export interface SoftwarePasskeyAssertion {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle: string;
}

interface ClientDataOverrides {
  /** The RP id whose hash goes into the authenticator data. */
  rpId?: string;
  /** The origin written into clientDataJSON. */
  origin?: string;
  /** clientDataJSON "type". */
  type?: string;
  /** Extra clientDataJSON members, e.g. { crossOrigin: true }. */
  clientDataExtra?: Record<string, unknown>;
  /** Replaces clientDataJSON altogether (raw bytes). */
  clientDataJSON?: Uint8Array;
  /** Authenticator data flags byte. */
  flags?: number;
  signCount?: number;
  /** Replaces the credential id sent beside the response (base64url). */
  responseCredentialId?: string;
}

export interface SoftwarePasskeyCreateOptions extends ClientDataOverrides {
  /** The challenge from /register/options, written into clientDataJSON as it is. */
  challenge: string;
  /** The user id from /register/options (base64url); kept as this passkey's user handle. */
  userId: string;
  aaguid?: string;
  /** The credential id inside the attested data (raw bytes). */
  attestedCredentialId?: Uint8Array;
  /** The COSE algorithm label written into the public key. */
  algorithm?: number;
  /** Replaces the COSE public key bytes. */
  cosePublicKey?: Uint8Array;
  /** Attestation format and statement; an iPhone sends "none" and an empty map. */
  fmt?: string;
  attStmt?: Map<number | string, CborValue>;
  /** Self attestation ("packed") signed with this key instead of fmt "none". The
   *  passkey's own key verifies; any other key makes the library answer verified: false. */
  packedSelfAttestationKey?: KeyObject;
  /** Replaces the authenticator data (raw bytes). */
  authenticatorData?: Uint8Array;
  /** Replaces the whole attestation object (raw bytes). */
  attestationObject?: Uint8Array;
}

export interface SoftwarePasskeyGetOptions extends ClientDataOverrides {
  /** The challenge from /login/options, written into clientDataJSON as it is. */
  challenge: string;
  /** Replaces the user handle (base64url). */
  userHandle?: string;
  /** Signs with another key: the library then answers verified: false. */
  signingKey?: KeyObject;
  /** Replaces the authenticator data (raw bytes); it is still what gets signed. */
  authenticatorData?: Uint8Array;
  /** Replaces the signature (raw bytes). */
  signature?: Uint8Array;
}

export class SoftwarePasskey {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  /** Raw credential id: 20 random bytes, like an iPhone's. */
  readonly rawCredentialId: Buffer;
  /** Set by create(): what a real authenticator stores and returns on every sign-in. */
  userHandle: string | null = null;

  constructor(options: { credentialId?: Uint8Array; privateKey?: KeyObject; publicKey?: KeyObject } = {}) {
    const pair = options.privateKey && options.publicKey
      ? { privateKey: options.privateKey, publicKey: options.publicKey }
      : generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
    this.rawCredentialId = Buffer.from(options.credentialId ?? randomBytes(20));
  }

  /** The credential id as the app sends it: unpadded base64url. */
  get credentialId(): string {
    return toBase64Url(this.rawCredentialId);
  }

  /** The public key as COSE EC2 bytes (77 bytes for P-256). */
  cosePublicKey(algorithm: number = COSE_ES256): Buffer {
    const jwk = this.publicKey.export({ format: 'jwk' });
    return encodeCbor(new Map<number | string, CborValue>([
      [1, 2], // kty: EC2
      [3, algorithm],
      [-1, 1], // crv: P-256
      [-2, Buffer.from(String(jwk.x), 'base64url')],
      [-3, Buffer.from(String(jwk.y), 'base64url')],
    ]));
  }

  private clientData(type: string, challenge: string, overrides: ClientDataOverrides): Buffer {
    if (overrides.clientDataJSON) return Buffer.from(overrides.clientDataJSON);
    return Buffer.from(JSON.stringify({
      type: overrides.type ?? type, challenge, origin: overrides.origin ?? ADMIN_PASSKEY_ORIGIN, ...overrides.clientDataExtra,
    }), 'utf8');
  }

  private authenticatorDataHead(defaultFlags: number, overrides: ClientDataOverrides): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(overrides.signCount ?? 0, 0);
    return Buffer.concat([sha256(Buffer.from(overrides.rpId ?? ADMIN_PASSKEY_RP_ID, 'utf8')),
      Buffer.from([overrides.flags ?? defaultFlags]), counter]);
  }

  /** What ASAuthorizationPlatformPublicKeyCredentialProvider returns for a registration request. */
  create(options: SoftwarePasskeyCreateOptions): SoftwarePasskeyRegistration {
    this.userHandle = options.userId;
    const clientDataJSON = this.clientData('webauthn.create', options.challenge, options);
    const attestedId = Buffer.from(options.attestedCredentialId ?? this.rawCredentialId);
    const authenticatorData = options.authenticatorData ? Buffer.from(options.authenticatorData) : Buffer.concat([
      this.authenticatorDataHead(IOS_REGISTRATION_FLAGS, options),
      Buffer.from((options.aaguid ?? APPLE_PASSKEY_AAGUID).replace(/-/g, ''), 'hex'),
      Buffer.from([attestedId.length >> 8, attestedId.length & 0xff]), attestedId,
      Buffer.from(options.cosePublicKey ?? this.cosePublicKey(options.algorithm)),
    ]);
    let fmt = options.fmt ?? 'none';
    let attStmt = options.attStmt ?? new Map<number | string, CborValue>();
    if (options.packedSelfAttestationKey) {
      fmt = options.fmt ?? 'packed';
      attStmt = options.attStmt ?? new Map<number | string, CborValue>([
        ['alg', COSE_ES256],
        ['sig', sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), options.packedSelfAttestationKey)],
      ]);
    }
    const attestationObject = options.attestationObject ? Buffer.from(options.attestationObject) : encodeCbor(
      new Map<number | string, CborValue>([['fmt', fmt], ['attStmt', attStmt], ['authData', authenticatorData]]));
    return {
      credentialId: options.responseCredentialId ?? toBase64Url(attestedId),
      clientDataJSON: toBase64Url(clientDataJSON),
      attestationObject: toBase64Url(attestationObject),
    };
  }

  /** What the provider returns for an assertion (sign-in) request. */
  get(options: SoftwarePasskeyGetOptions): SoftwarePasskeyAssertion {
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, options);
    const authenticatorData = options.authenticatorData ? Buffer.from(options.authenticatorData)
      : this.authenticatorDataHead(IOS_ASSERTION_FLAGS, options);
    const signature = options.signature ? Buffer.from(options.signature)
      : sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), options.signingKey ?? this.privateKey);
    const userHandle = options.userHandle ?? this.userHandle;
    if (userHandle === null) throw new Error('This software passkey was never created: pass userHandle, or call create() first');
    return {
      credentialId: options.responseCredentialId ?? this.credentialId,
      clientDataJSON: toBase64Url(clientDataJSON),
      authenticatorData: toBase64Url(authenticatorData),
      signature: toBase64Url(signature),
      userHandle,
    };
  }
}

export function createSoftwarePasskey(options: ConstructorParameters<typeof SoftwarePasskey>[0] = {}): SoftwarePasskey {
  return new SoftwarePasskey(options);
}
