export type BitwardenStorageMode = "attachment" | "note" | "both";

export interface SecretMeta {
  name: string;
  updatedAt?: string;
}

export interface RepoDiscovery {
  repository: string;
  environments: string[];
  repository_secrets: SecretMeta[];
  environment_secrets: Record<string, SecretMeta[]>;
  repository_variables: Record<string, string>;
  environment_variables: Record<string, Record<string, string>>;
}

export interface SecretsBackupPayload {
  schema_version: 1;
  repository: string;
  backed_up_at: string;
  repository_secrets: Record<string, string>;
  environment_secrets: Record<string, Record<string, string>>;
  repository_variables: Record<string, string>;
  environment_variables: Record<string, Record<string, string>>;
}

export interface BitwardenAttachment {
  id?: string;
  fileName?: string;
}

export interface BitwardenItem {
  id: string;
  name?: string;
  type?: number;
  folderId?: string | null;
  notes?: string | null;
  attachments?: BitwardenAttachment[];
  [key: string]: unknown;
}

export interface BitwardenFolder {
  id: string;
  name?: string;
}

export interface GhSecretsBackupOptions {
  repo?: string;
  folder: string;
  storage: BitwardenStorageMode;
  includeVars: boolean;
  dryRun: boolean;
}

export interface GhSecretsRestoreOptions {
  repo?: string;
  folder: string;
  includeVars: boolean;
  dryRun: boolean;
}

export interface GhSecretsPutOptions {
  repo?: string;
  folder: string;
  storage: BitwardenStorageMode;
  name: string;
  file?: string;
  fromStdin?: boolean;
  notes?: string;
  dryRun: boolean;
}
