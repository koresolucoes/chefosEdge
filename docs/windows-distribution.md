# Distribuição Windows — ChefOS Edge

## Escopo do instalador

Pacote **piloto Windows x64**, não release homologada para restaurante. Reutiliza o Core e Portal oficiais fixados, com runtime Node 24.21.0, PostgreSQL 17.10 e OpenSSL nativo incluídos. A interface operacional permanece no navegador.

O launcher nativo controla o processo local sem terminal aberto. Não é serviço Windows, não inicia no boot e não inclui sincronização cloud, fiscal/TEF, trust TLS de LAN ou conformidade legal do ponto. O certificado de desenvolvimento não é instalado no trust store do Windows.

## Privacidade e publicação

O repositório Edge é público. `.runtime`, `.data`, `test-results`, `release`, executáveis/DLLs/ícones gerados e secrets estão ignorados. O instalador completo contém código e assets privados do Core/Portal; portanto é **entrega local privada**, não asset de release pública do GitHub. A ausência de licença pública no Core não concede redistribuição pública.

A logo SVG usada é `public/chefos-symbol.svg` do repositório `koresolucoes/chefOSLandingPage`, blob `5e7be3c8e02d9bf4ce4b840e21389d2dcc8bd507`. O SVG e os derivados ficam locais em `.runtime/branding`, usados sob a autorização específica do proprietário para este executável. O símbolo mantém as formas e cores; somente padding quadrado é adicionado para o ícone.

## Programa e dados separados

- Programa padrão: `%LOCALAPPDATA%\Programs\ChefOS Edge`.
- Dados padrão: `%LOCALAPPDATA%\ChefOS Edge\Data`.
- A atualização e desinstalação do programa **não apagam a pasta Data**.
- Credenciais sintéticas e códigos de pareamento são criados no primeiro início em `Data\pilot-access.json`, com ACL privada; não entram no instalador.
- Operação atual: somente `https://localhost:4313`, não LAN.
- Antes de atualizar ou desinstalar, encerre o Edge pelo launcher e confirme que o servidor parou. Não encerre a energia para parar o serviço local.
- Recomenda-se a pasta padrão. A instalação recusa caminho de programa acima de 90 caracteres, evitando falhas na extração das dependências por MAX_PATH.
- Caminhos de dados com espaços e acentos foram testados em PostgreSQL real; o alvo físico é vinculado por um desafio binário relativo ao cluster, sem decodificar ou "consertar" o caminho informado pelo servidor Windows.

## Receita de compilação

Pré-requisitos privados: Core fixado em `.runtime/core`, Portal offline em `.runtime/portal`, Node portátil `node.exe` + `LICENSE` em `.runtime/node`, OpenSSL nativo + duas DLLs + licença em `.runtime/openssl`, SVG autorizado em `.runtime/branding/chefos-symbol.svg`. O host de build é Windows x64 e Node 24.21.0.

```bash
npm ci
npm --prefix .runtime/build-tools install --no-audit --no-fund innosetup-compiler@6.3.1 @resvg/resvg-js@2.6.2 png-to-ico@3.0.1
npm run package:portal
npm run package:windows
```

O compilador C# usa o .NET Framework do Windows (`Framework64/v4.0.30319/csc.exe`); não requer .NET SDK. A receita usa cache npm para dependências de produção, locks com integrity, `--ignore-scripts` e recusa fontes/payload com links. O Core instalado é verificado por hashes de todos os arquivos de fonte/SQL; não exige Git no computador de destino. Isso detecta corrupção, **não substitui assinatura criptográfica do fornecedor**.

Artifacts em `release/`: instalador, recibo de payload e relatório de SHA-256. O build report começa como `built-not-yet-installation-verified`; só instalação e smoke reais podem confirmar distribuição exercitada.

O `.exe` não possui assinatura Authenticode: o Windows/SmartScreen pode alertar sobre editor desconhecido. Não desligue antivírus ou SmartScreen para instalá-lo; confira a origem e o hash.

## Gates de entrega

Além dos testes do backend/Portal, validar:

1. Compilar launcher nativo com recursos de ícone e manifest Windows.
2. Iniciar runtime staged com PATH restrito (sem Git, npm, Node ou OpenSSL externos).
3. Compilar instalador Inno Setup e verificar PE/ícone/SHA-256.
4. Instalar em pasta isolada de teste e executar **o launcher instalado** com smoke real.
5. Iniciar GUI instalada, confirmar Portal/status e encerrar pelo canal stdin; nenhum processo/porta sobrar.
6. Desinstalar programa de teste sem apagar os dados externos; registro/atalhos próprios devem ser removidos.
7. Testes seriais, typecheck/build, auditoria de produção e revisão independente antes do push.

Linux, serviço Windows/boot automático, 24h offline, restauração completa e LAN continuam fora desta verificação.
