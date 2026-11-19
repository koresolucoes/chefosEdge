# ChefOS Edge — piloto local

Parte do ChefOS, uma plataforma de gestão de restaurantes. O Edge explora como manter os fluxos de atendimento, cozinha e caixa em execução local.

[Case técnico e visão da arquitetura](https://github.com/koresolucoes/koresolucoes/blob/main/chefos.md) · [Site do produto](https://chefos.online)

Piloto de **Edge principal**, reutilizando o Core e o Portal oficiais. PDV, KDS, ponto e caixa usam PostgreSQL local real. Não é uma interface fictícia nem um clone das regras de negócio.

**Situação:** piloto local Windows, ainda não homologado para restaurante, LAN, Linux ou um dia contínuo offline. Os resultados de 103 testes e da revisão independente do piloto anterior são históricos e não aprovam automaticamente a versão atual. A última suíte completa registrada nas [especificações de evolução](.hermes/plans/2026-10-10_061602-edge-control-center-offline.md) mantém falhas e um teste cancelado. Instalador `.exe` gerado com o símbolo oficial ChefOS, launcher sem console e dados separados; distribuição Windows e vínculo de conta permanecem com gates pendentes.

**Publicação:** este repositório contém somente código-fonte, testes, documentação e especificações do piloto. O envio ao GitHub não é uma release homologada nem um deploy; componentes privados e dados locais não são publicados.

## Abrir no Windows

**Instalador privado local:** `release/ChefOS-Edge-Setup-0.1.0-pilot.1-win-x64.exe`. O runtime completo inclui Core/Portal privados e não é publicado no remoto público. Após instalar, abra o atalho **ChefOS Edge** no Menu Iniciar: o launcher supervisiona o servidor sem terminal aberto. Não é serviço Windows e não inicia automaticamente no boot.

Programa: `%LOCALAPPDATA%\Programs\ChefOS Edge`. Dados: `%LOCALAPPDATA%\ChefOS Edge\Data`; códigos/PINs fictícios em `Data\pilot-access.json`. A desinstalação preserva esses dados. O executável não possui assinatura Authenticode e pode disparar aviso de editor desconhecido. Receita e limites em [Distribuição Windows](docs/windows-distribution.md).

**Alternativa de desenvolvimento:** no projeto `chefosEdge`, execute **`run-pilot.cmd`**. Ele usa o Node 24 portátil em `.runtime/node`, sem depender do Node global. Nesse modo, mantenha o terminal aberto.

Interface: **https://localhost:4313/pos**

- `/pos`: PDV e mesas.
- `/kds`: cozinha/expedição.
- `/cashier`: caixa.
- `Meu ponto`: jornada do empregado identificado.

O certificado é de desenvolvimento e não foi instalado como confiável no sistema. O navegador pode pedir autorização para abrir o endereço local. Não remova validação TLS global nem use esse certificado para liberar acesso LAN.

### Pareamento e identificação

O piloto contém **somente dados fictícios**. Códigos WEB e PINs gerados ficam no arquivo local privado `.data/pilot-access.json`:

- `web.pdv.code` / `web.kds.code`: configurar dois perfis de navegador diferentes.
- `employees.pdv.pin` / `employees.kds.pin`: identificar os respectivos empregados.

Abra esse arquivo apenas na própria máquina. Não cole valores em chat, Git, logs ou documentos. O arquivo é protegido por ACL no Windows. Gestão humana/cloud permanece bloqueada; o piloto não inventa identidade administrativa.

**Ctrl+C** encerra preservando os dados. Um processo parado não fornece serviço à interface; isso é diferente de indisponibilidade da nuvem.

## Comandos realmente exercitados

```bat
run-pilot.cmd --smoke
```

Inicia PostgreSQL/HTTPS/Portal, consulta readiness, cria e relê um backup do ponto, depois encerra. O teste foi executado também sobre os dados persistentes do projeto.

Com Node **24** no PATH:

```bash
npm start
npm run pilot -- --help
npm test
npm run typecheck
npm run build
npm run start:built -- --smoke
```

O comando compilado mantém `--import tsx`, necessário para carregar o Core source fixado. O teste compilado também foi executado com diretório/portas próprios.

Linux tem launcher `bash scripts/run-pilot.sh`, mas **não foi executado/homologado nesta máquina Windows**. PostgreSQL nativo não deve ser iniciado como root. Não usar a mera presença do script como prova de suporte validado.

## Dados, proteções e backup

- PostgreSQL 17.10 nativo; 46 migrations Core.
- Runtime sem superuser/BYPASSRLS e sem membership administrativa.
- Seed idempotente: reiniciar não recria empregados/entrada de estoque/punches existentes.
- Fence HTTP para **criação de pedidos**: retry na mesma sessão reutiliza o recibo original; mesma chave após novo login recebe `409 EDGE_COMMAND_SESSION_CHANGED`.
- O fence é **fail-closed, não exactly-once**. Não criar chave nova para repetir uma venda incerta: reconciliar visualmente primeiro. Pagamentos e outros comandos não receberam um novo fence cross-session.
- Journal de ponto capturado na transação original do punch, com payload allowlist e sem credenciais.
- História anterior à instalação é importada explicitamente como `BACKFILL`, sem repetir punches.

Com o servidor **parado**, `run-pilot.cmd --backup-point` gera uma cópia verificável em `.data/backups/`. É backup **somente do journal de ponto**, não do banco inteiro; não implementa restore, scheduler ou cópia fora da máquina. SHA-256 detecta corrupção, não prova autenticidade jurídica.

Não apagar `.data` para reiniciar. Os dados operacionais, configuração e material TLS são persistentes.

## Componentes privados e publicação

O remoto Edge é público. `.runtime/core`, `.runtime/portal`, `.runtime/node`, `.data`, bundles, credenciais e evidências locais estão ignorados. **Não publicá-los no remoto público.**

O checkout local já contém as dependências privadas. Uma cópia somente do source Edge precisa provisionar novamente os componentes autorizados e seus builds. Publicar o source Edge não instala nem implanta o servidor em produção; o instalador completo é entregue separadamente, de forma privada.

## Limites de homologação

- Loopback somente: não conecta tablets/terminais via LAN.
- Linux não executado; 24h contínuas offline não demonstradas.
- Falha de energia, restauração integral e failover não homologados.
- Sem sync cloud bidirecional homologada, TEF/fiscal ou impressão de produção.
- Ponto não homologado para REP/Portaria 671.
- Auditoria axe do PDV mantém uma ocorrência de contraste e três de landmarks; acessibilidade das demais telas não foi certificada.

Detalhes/evidências: `docs/pilot-verification.md`, `docs/session-fence.md`, `docs/attendance-journal.md`, `docs/portal-offline.md`.
