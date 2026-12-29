import { Column, EllipsiesBaseModelUUID, Entity } from "@similie/ellipsies";
import { EnvCrypt } from "@similie/hyphen-command-server-types";
import type { SignInKind } from "./types";

export type Encrypted = { value: string; iv: string };

/**
 * A place that flows send to or ask, with what signs in there. The secrets are
 * encrypted and never leave the API again: people can replace them, not read them.
 */
@Entity("connection", { schema: "public" })
export default class Connection extends EllipsiesBaseModelUUID {
  @Column("varchar", { name: "name" })
  public name: string;

  /** The name of its definition, such as "web". */
  @Column("varchar", { name: "service" })
  public service: string;

  /** What the definition asks for, besides secrets. */
  @Column("jsonb", { name: "values", default: () => "'{}'" })
  public values: Record<string, unknown>;

  @Column("varchar", { name: "sign_in", default: "none" })
  public signIn: SignInKind;

  @Column("jsonb", { name: "secrets", default: () => "'{}'" })
  public secrets: Record<string, Encrypted>;

  /** Addresses inside the network of the server that it may go to. Only an admin adds one. */
  @Column("jsonb", { name: "inside", default: () => "'[]'" })
  public inside: string[];

  public static encrypt(value: string): Encrypted {
    const iv = EnvCrypt.cipherIv();
    return { value: new EnvCrypt(iv).encrypt(value), iv };
  }
  public readSecrets(): Record<string, string> {
    return Object.fromEntries(
      Object.entries(this.secrets).map(([key, { value, iv }]) => [key, new EnvCrypt(iv).decrypt(value)]),
    );
  }
}
