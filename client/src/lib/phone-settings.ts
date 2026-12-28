export interface PhoneSettings {
  user: string;
  /** Only the profile selected in Android can manage the watch and Android Auto. */
  current: boolean;
  access: 'network' | 'signedIn' | 'signedOut';
  notifications: boolean;
  permission: boolean;
  notificationStatus: string;
  watch: string | null;
  error?: string;
}
