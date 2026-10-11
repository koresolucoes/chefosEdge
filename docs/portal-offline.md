# Portal oficial: pacote privado e HTTPS offline

## Entrega e limites

O Edge usa o **build real do Portal ChefOS**, sem outra interface, PDV genérico, banco no navegador ou API simulada. `packagePortal()` copia somente `dist/` e os três arquivos oficiais de runtime para um artefato privado, sem alterar o clone de referência. SHA de referência: `55bd7ba8f821e737388cfd85df15d627c0809129`.

Arquivos de integração públicos: `src/portal/package.ts`, `src/portal/server.ts`, `scripts/package-portal.ts`, `tests/portal.test.ts` e este documento. Os bundles, marca, fontes e notices ficam **somente em `.runtime/portal/`**, ignorado pelo Git. O cache de packs de fontes fica em `.runtime/fontsCache/`, também ignorado. Não publicar esses diretórios nem executar push/deploy.

O pacote não fornece operação offline por si só: pareamento, PIN, ponto, PDV, KDS e caixa dependem do Core local autoritativo, dos seus dados e das suas permissões. Gestão continua dependendo do Auth; um Auth gerencial desabilitado não é substituído por autenticação fictícia. Nenhum desses fluxos foi homologado por esta suíte de empacotamento. Não há declaração de paridade visual de 90%, fila durável no browser, biometria, mapas offline, adquirente ou emissão fiscal.

## Empacotar

Executar na raiz do Edge com Node 24 e as dependências já instaladas:

```bash
node node_modules/tsx/dist/cli.mjs scripts/package-portal.ts
```

Ou informar os caminhos explicitamente:

```bash
node node_modules/tsx/dist/cli.mjs scripts/package-portal.ts \
  --source 'C:/Users/Kores/AppData/Local/hermes/profiles/chefos/cache/edge-pilot-portal' \
  --destination 'C:/Users/Kores/chefosEdge/.runtime/portal'
```

API:

```ts
const packaged = await packagePortal({ sourceDir, destinationDir });
// packaged.root, packaged.manifest, packaged.manifestSha256
```

Sem argumentos, a fonte é o cache `edge-pilot-portal` do perfil ChefOS sob o diretório pessoal e o destino é `.runtime/portal` relativo ao diretório de execução. Exige o commit oficial fixado e fontes rastreadas sem alterações. Destinos fora de `.runtime`, Core, cache de fontes, sobreposição com a fonte, junctions/symlinks ou diretórios não gerenciados são recusados. Uma substituição é preparada em diretório temporário privado e promovida somente depois de pronta, removendo assets antigos; não empacotar durante execução do servidor.

A primeira preparação baixa **apenas os packs fixados do registry npm**, sem instalar dependências na raiz e sem executar scripts. SHA-512 dos packs é validado antes do uso; uma segunda preparação funciona com acesso externo negado usando o cache. O processo não lê `.env`, tokens, senha ou configuração de produção.

### Transformações reproduzíveis do artefato

- Mantém os três bundles JS e `logo.svg` byte a byte; não recompila nem altera componentes, templates, cores, fluxos ou geometria oficial 4/6/8.
- Usa Inter, Space Grotesk e JetBrains Mono de `@fontsource-variable/*@5.3.0` e Material Symbols Outlined de `@fontsource-variable/material-symbols-outlined@5.3.8`, com licenças SIL OFL 1.1 preservadas. Inclui 17 WOFF2 oficiais, incluindo o conjunto completo de símbolos com os eixos FILL=0, wght=400, GRAD=0, opsz=24 e ligaturas.
- Reaproveita o CSS Leaflet que já está no build oficial. Remove somente o link redundante a unpkg e os imports de Google Fonts, substituídos por CSS/fontes locais com nomes derivados dos hashes.
- Retira do CSS as três imagens decorativas legadas Unsplash, mantendo os fundos de cores existentes, sem ilustrações substitutas. A CSP do wrapper também retira permissões visuais remotas; tiles de mapas externos não são uma capacidade offline deste piloto.
- Não expõe `face-bridge.html`, os descritores de hosting externo `_headers`/`_redirects` ou o `chefos-config.js` antigo. A configuração é resposta virtual gerada pelo handler oficial, não um arquivo estático que possa conservar outra origem.
- Inclui notices das fontes e das bibliotecas principais em `dist/notices/`. Essa seleção **não é um SBOM completo** nem licença para redistribuir aplicação/marca/assets ChefOS.

`manifest.json` registra SHA-256 e bytes de cada entrada de origem e saída, o commit, a versão de transformação, URLs/versionamento/SRI e SHA-256 dos packs. Não contém credenciais nem data variável. O hash do manifesto é devolvido pela API e impresso pelo CLI.

## Conectar aos front doors do parent

```ts
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startPortal } from './src/portal/server.js';

const config = {
  coreUrl: 'https://localhost:4310',
  authUrl: 'https://localhost:4311',
  managementUrl: 'https://localhost:4312',
  operationalUrl: 'https://localhost:4313',
};
const tls = {
  key: await readFile('.data/tls/key.pem'),
  cert: await readFile('.data/tls/cert.pem'),
};
const root = resolve('.runtime/portal');
const management = await startPortal({ root, host: '127.0.0.1', port: 4312, config, tls });
const operational = await startPortal({ root, host: '127.0.0.1', port: 4313, config, tls });
// management.server / operational.server; await management.stop(); await operational.stop();
```

O servidor retorna `{server, stop, url}`. `url` informa o endereço de bind HTTPS e a porta real, útil para smoke; **abrir a UI nas origens canônicas `https://localhost:4312` e `https://localhost:4313`**, pois o Portal decide Gestão/Operação pelo host, incluindo porta. Não substituir `localhost` por IP só no navegador ou em uma das quatro origens.

São obrigatórias exatamente as quatro chaves, com origens HTTPS canônicas, distintas, em loopback e no mesmo hostname. Não aceita segredo, chave extra, origem parcial, credencial na URL, path/query/hash, HTTP ou fallback de produção. O bind do piloto é exclusivamente `127.0.0.1`; porta 0 é permitida para fixtures. Core e Auth continuam em suas próprias origens, **sem proxy same-origin para APIs**. Preservar CORS exata, cookies Secure/HttpOnly/SameSite e transporte WEB no Core; não usar a identidade NATIVE do daemon como identidade do navegador.

O wrapper importa dinamicamente as cópias privadas oficiais de `config.mjs`, `serve.mjs` e `security.mjs`. Reusa o request handler estático original com TLS mínimo 1.2. Mantém todos os headers originais e apenas restringe a CSP retirando permissões para Google Fonts, unpkg, Unsplash e OpenStreetMap. `/api` e `/v1`, variações codificadas/maiúsculas, traversal, caminhos de runtime e arquivos privados são recusados. POST/PUT/PATCH/DELETE/OPTIONS não executam comandos. Não devolve sucesso de operação, cookies, proxy de API ou diagnóstico cru.

**Não iniciar `runtime/serve.mjs` diretamente:** o entry point original usa HTTP e defaults de produção. Usar `startPortal()` com configuração completa e TLS fornecido pelo parent. O servidor não instala certificados no sistema nem gera material TLS. O certificado de desenvolvimento do parent ainda requer uma decisão explícita de confiança no ambiente de aceite; o piloto não comprova HTTPS confiável em LAN.

## Evidência executada

```bash
# Ciclos RED: cada filtro foi executado antes da implementação respectiva.
node node_modules/tsx/dist/cli.mjs --test --test-name-pattern='<filtro>' tests/portal.test.ts
# GREEN/regressão sem acessar banco nem modificar o TLS persistente do parent:
node node_modules/tsx/dist/cli.mjs --test tests/config.test.ts tests/portal.test.ts
node node_modules/typescript/bin/tsc --noEmit
# Artefato real padrão:
node node_modules/tsx/dist/cli.mjs scripts/package-portal.ts
```

Filtros RED e falhas reais observadas:

| Filtro | Falha antes da implementação |
| --- | --- |
| `packages the official` | módulo de empacotamento ausente |
| `makes the official` | HTML ainda continha Google Fonts/unpkg |
| `refuses packaging` | destino público não era recusado |
| `repackages deterministically` | asset antigo alterava o manifesto |
| `rejects modified official` | clone isolado modificado ainda era aceito |
| `serves the real Portal` | módulo HTTPS ausente |
| `requires four explicit` | configuração vazia iniciava com defaults de produção |
| `preserves the official security` | CSP mantinha permissões remotas |
| `denies API namespaces` | `/V1/devices/self` recebia HTML/200 |
| `requires explicit TLS` | listener em `0.0.0.0` era aceito |
| `serves every packaged asset` | asset inexistente sem extensão recebia HTML/200 |
| `CLI creates` | script de empacotamento ausente |
| `does not overwrite` | diretório não gerenciado era substituído |

Resultado da verificação: **13 testes Portal + 3 testes existentes de validação de configuração, 16 passaram; typecheck sem erros**. As fixtures geram certificados próprios de um dia com OpenSSL, usam portas efêmeras e são removidas no scratch do perfil. Somente o cliente de teste permite o certificado temporário; o smoke de saúde também verifica TLS com a CA explícita da fixture. Nenhuma alteração ao trust store do Windows ou flag global para ignorar TLS.

A suíte faz HTTP real sobre TLS, verifica os 37 arquivos servidos (incluindo 17 fontes) por hash, headers/MIME/cache, GET/HEAD e configuração com somente quatro chaves, 19 caminhos recusados e 5 métodos não estáticos. A proteção de arquivos externos foi exercitada com **junction real no Windows**, sem pular o teste original por falta de privilégio para symlink de arquivo. A prova de empacotamento sem rede usa packs reais do cache e nega `fetch`, sem respostas simuladas de download.

Artefato padrão verificado: `.runtime/portal`, **40 arquivos de payload + `manifest.json`**. SHA-256 do manifesto: `6f40349bb31b8260807a89578f43958d4c169b05df50bfc4646030ab66963617`. Hashes de assets e runtime estão no manifesto privado; `git check-ignore` confirmou Portal/cache e o clone original permaneceu limpo.

A suíte global de PostgreSQL/seed e E2E autenticado ficam para o parent, sem concorrência com seu banco. Não foram feitos login/clicks de browser, pareamento, venda, transição KDS, ponto persistido ou fechamento de caixa nesta tarefa.
