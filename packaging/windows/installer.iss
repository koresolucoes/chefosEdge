#define AppName "ChefOS Edge"
#define AppVersion "0.1.0"
#ifndef Stage
  #error Stage path required
#endif
#ifndef Output
  #error Output path required
#endif
[Setup]
AppId={{96732C8A-F472-42D2-9AE4-381A0A4D7D50}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName=ChefOS Edge 0.1.0 — Piloto Windows
AppPublisher=ChefOS
DefaultDirName={localappdata}\Programs\ChefOS Edge
DefaultGroupName=ChefOS Edge
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableProgramGroupPage=yes
WizardStyle=modern
SetupIconFile={#Stage}\assets\chefos.ico
UninstallDisplayIcon={app}\ChefOSEdge.exe
OutputDir={#Output}
OutputBaseFilename=ChefOS-Edge-Setup-0.1.0-pilot.2-win-x64
Compression=lzma2/fast
SolidCompression=yes
CloseApplications=yes
CloseApplicationsFilter=ChefOSEdge.exe
RestartApplications=no
SetupLogging=yes
[Languages]
Name: "portugues"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"
[Tasks]
Name: "desktopicon"; Description: "Criar atalho na Área de Trabalho"; Flags: unchecked
[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{group}\ChefOS Edge"; Filename: "{app}\ChefOSEdge.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\ChefOS Edge"; Filename: "{app}\ChefOSEdge.exe"; WorkingDir: "{app}"; Tasks: desktopicon
[Run]
Filename: "{app}\ChefOSEdge.exe"; Description: "Iniciar ChefOS Edge"; Flags: nowait postinstall skipifsilent
[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if Length(ExpandConstant('{app}')) > 90 then
    Result := 'Escolha uma pasta de instalação com até 90 caracteres. O caminho padrão é recomendado para evitar o limite de caminhos do Windows.';
end;

function InitializeSetup(): Boolean;
begin
  if WizardSilent then Result := True
  else Result := MsgBox('ChefOS Edge — piloto local Windows.' + #13#10 + #13#10 +
    'Inclui PDV, KDS, caixa e ponto do Portal oficial. Funciona somente neste computador (localhost), com certificado HTTPS de desenvolvimento. O navegador exibirá um aviso de certificado.' + #13#10 + #13#10 +
    'Não homologado para operação real, LAN, fiscal/TEF ou ponto legal. O programa não instala um serviço Windows e não inicia automaticamente com o Windows.' + #13#10 + #13#10 +
    'Dados em %LOCALAPPDATA%\ChefOS Edge\Data. Atualizações e desinstalação preservam essa pasta. Continuar?', mbConfirmation, MB_YESNO) = IDYES;
end;
