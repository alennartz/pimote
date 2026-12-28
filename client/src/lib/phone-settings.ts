export type PhoneSettingsAction =
  | 'settings.servers'
  | 'settings.profile'
  | 'settings.browser'
  | 'settings.signIn'
  | 'settings.signOut'
  | 'settings.resetCalls'
  | 'settings.notifications'
  | 'settings.permission'
  | 'settings.watch'
  | 'settings.drive';

export interface PhoneSettings {
  user: string;
  /** Only the profile selected in Android can manage the watch and Android Auto. */
  current: boolean;
  access: 'network' | 'signedIn' | 'signedOut';
  /** Absent on Android versions that manage access in a native profile page. */
  siteCalls?: boolean;
  notifications: boolean;
  permission: boolean;
  notificationStatus: string;
  watch: string | null;
  error?: string;
}
