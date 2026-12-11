export interface UserSettings {
  schemaVersion: 1;
  updatedAt: string;
  enabledModelIds: string[] | null;
  scoutModelId: string | null;
  copywriterModelId: string | null;
}

export interface UserSettingsUpdate {
  enabledModelIds?: string[] | null;
  scoutModelId?: string | null;
  copywriterModelId?: string | null;
}
