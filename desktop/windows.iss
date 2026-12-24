[Setup]
AppId=com.pimote.desktop
AppName=Pimote
AppVersion={#Version}
AppPublisher=Pimote
DefaultDirName={localappdata}\Programs\Pimote
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableDirPage=yes
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\Pimote\bin\launcher.exe
SetupIconFile=pimote.ico
WizardStyle=modern
Compression=lzma2/fast
SolidCompression=yes
CloseApplications=yes
RestartApplications=no

[InstallDelete]
; Only replace the private application payload, never user state or the uninstaller.
Type: filesandordirs; Name: "{app}\Pimote"; Check: FileExists(ExpandConstant('{app}\Pimote\Resources\pimote\installer.json'))

[Files]
Source: "{#Payload}\*"; DestDir: "{app}\Pimote"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Pimote"; Filename: "{app}\Pimote\bin\launcher.exe"; WorkingDir: "{app}\Pimote\bin"; AppUserModelID: "com.pimote.desktop"

[Run]
Filename: "{app}\Pimote\bin\launcher.exe"; WorkingDir: "{app}\Pimote\bin"; Description: "Open Pimote"; Flags: postinstall nowait skipifsilent
