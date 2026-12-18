# ChefOS Edge piloto.2

O piloto reconstruído usa o Core local na revisão `b1441210ad199cf2fa41823d4e4f7182395a75f8` da branch privada `codex/edge-local-core-security` e o Portal na revisão `55bd7ba8f821e737388cfd85df15d627c0809129`. O build registra a revisão do Core e confere os hashes de fonte, migrações e lockfile ao iniciar. A publicação deste repositório contém o código Edge e as receitas de build dos instaladores. Os executáveis completos contêm dependências privadas e são entregues ao responsável em canal autorizado.

## Fedora 43 x86_64

Prepare Node.js 24 e npm no PATH, as dependências de desenvolvimento do Edge, o checkout privado do Core fixado em `.runtime/core` e o Portal empacotado em `.runtime/portal`. O build requer `rpm-build`, `tar` e `openssl`. O script instala as dependências de produção pelos lockfiles e cria o RPM e o SHA-256 em `release/`.

```bash
npm ci
npm run package:portal -- --source /caminho/do/portal-fixado
bash packaging/fedora/build.sh
```

A unidade `chefos-edge-pilot.service` usa um usuário de serviço e dados persistentes em `/var/lib/chefos-edge-pilot`. O serviço vem desabilitado. Para o ensaio local, use um diretório de teste novo e um banco de teste reservado. Confira o hash do RPM, instale em uma estação autorizada e rode o smoke com os binários instalados como usuário comum. O smoke verifica Core, Portal, diário de ponto e encerramento.

```bash
cd /usr/lib/chefos-edge-pilot
data=$(mktemp -d "$HOME/chefos-edge-smoke.XXXXXX")
node-24 --import tsx dist/src/server.js --smoke \
  --data-dir="$data" --db-port=55572 --port-base=4870 \
  --database=chefos_edge_test_fedora_smoke
```

Ao repetir o smoke, use o mesmo diretório para verificar persistência. Uma execução sintética usa dados fictícios. O pareamento vinculado é um ensaio separado com emissor e unidade autorizados.

## Windows x64

Prepare o ambiente Windows com a versão exata do Node exigida pelo empacotador, as ferramentas de [distribuição Windows](windows-distribution.md), o Core fixado e o mesmo Portal. Execute `npm run package:windows` no Windows para gerar `ChefOS-Edge-Setup-0.1.0-pilot.2-win-x64.exe`. A release de cliente exige instalação e teste do launcher num Windows limpo, conferência da assinatura e verificação de que reinstalação preserva a pasta de dados.

## Passagem para o Codex CLI do Fedora

No Codex CLI local, abra este repositório na branch `codex/edge-pilot-dependency-refresh`. Instale somente um RPM fornecido pelo responsável com seu SHA-256 conferido, em ambiente de teste. Rode o smoke duas vezes, valide as permissões da estação e devolva os resultados resumidos ao responsável. Use uma unidade fictícia para criar pedidos e lançamentos de teste.

Para o ensaio físico, mantenha a rede da loja disponível e corte a saída para a internet da rede de homologação. Se a sessão do Codex CLI depender da mesma conexão, organize o ensaio previamente para gravar o resultado em arquivo e retomá-lo após reconectar. Confira a abertura do caixa, o pedido persistido após reinício e o recibo idempotente. O ensaio de volta para o Core exige que a versão candidata esteja autorizada e apresente o recibo de sincronização. Envie somente os resultados e identificadores de teste permitidos. Preserve senhas, PINs, chaves e pacotes de vínculo no equipamento.

## Escopo desta versão

O piloto opera localmente e o assistente suporta o vínculo por arquivo da versão 1. A família histórica Edge 0.3.0 incluía ativação, sincronização e retorno controlado documentados no Core. Essas capacidades exigem validação da implementação candidata, inclusive em uma unidade de homologação. [Contrato Edge do Core](https://github.com/koresolucoes/chefosCore/blob/b03a37abb6235ad43c546ee860bd98b6ad8b51a6/docs/contracts/core.edge.openapi.json)

## Pareamento de laboratório

Com os checkouts atuais do Core cloud e da Gestão e o runtime privado fixado preparado, execute a prova do proprietário e do terminal local. O runner inicia PostgreSQL descartável, sem chaves ou contas de produção.

```bash
bash tests/candidate/run-management.sh /caminho/do/core-cloud /caminho/do/portal-gestao
```

A prova consulta permissões pelo mesmo fluxo de Gestão, confirma a unidade, solicita um pacote de um Core real, importa no Edge e valida o pareamento e o PIN no Core local. Inclui a recusa para uma conta fora da unidade.
