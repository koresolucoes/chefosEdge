# Journal de ponto Edge-owned

## Integração

O módulo `src/runtime/attendance-journal.ts` acrescenta captura local ao Core fixado em `7c580613fb3bdd0b486d2665d73e02ed4506a549`. Não modifica as fontes, migrations, funções de domínio, punches ou regras de jornada do Core. O Core continua autorizando, validando a sequência e registrando a batida por `AttendanceRepository`.

Instalar **depois das migrations do Core e antes de aceitar batidas/rodar o seed**. Usar exclusivamente o `adminPool` local de bootstrap; nunca expor esse pool ou os helpers de exportação no navegador.

```ts
import { join } from 'node:path';
import {
  installAttendanceJournal,
  readAttendanceJournal,
  backfillAttendanceJournal,
  backupAttendanceJournal,
  verifyAttendanceJournalBackup,
} from './runtime/attendance-journal.js';

await installAttendanceJournal(database.adminPool);

// Opcional e explícito: importar punches anteriores à instalação.
const imported = await backfillAttendanceJournal(database.adminPool);

// Cursor é journalSequence, NÃO id do evento nem sequence do empregado.
const events = await readAttendanceJournal(database.adminPool, '0', 1000);
const nextCursor = events.at(-1)?.journalSequence ?? '0';

// Diretório local existente, absoluto e controlado pelo serviço.
const destination = join(absoluteLocalBackupDirectory, 'attendance-unique-name.json');
const receipt = await backupAttendanceJournal(database.adminPool, destination);
const checked = await verifyAttendanceJournalBackup(destination);
```

### Exports

| Export | Contrato |
| --- | --- |
| `installAttendanceJournal(adminPool)` | `Promise<void>`; instalação transacional/repetível, sem backfill implícito. |
| `readAttendanceJournal(adminPool, after = '0', limit = 1000)` | `Promise<AttendanceJournalEvent[]>`; cursor bigint decimal canônico, exclusivo; limite inteiro de 1 a 1000. |
| `backfillAttendanceJournal(adminPool)` | `Promise<number>`; quantidade importada; `ON CONFLICT(id) DO NOTHING`; preserva eventos existentes. |
| `backupAttendanceJournal(adminPool, destination)` | `Promise<AttendanceJournalBackupReceipt>`; snapshot completo do journal, arquivo novo e privado, leitura de verificação antes/depois da publicação. |
| `verifyAttendanceJournalBackup(absoluteLocalPath)` | `Promise<AttendanceJournalBackupReceipt>`; só filesystem, sem conexão PostgreSQL ou escrita. |
| Tipos | `AttendanceAction`, `AttendanceJournalEvent`, `AttendanceJournalBackupReceipt`. |

## Atomicidade e ownership

- Schema Edge: `edge_attendance_journal`; tabela `events`, pertencente ao administrador que instala.
- Única alteração estrutural no schema Core: trigger row-level `edge_attendance_journal_capture`, **AFTER INSERT** em `core_attendance.punches`.
- A trigger insere o evento **na mesma transação PostgreSQL da batida**. Não captura exceções nem agenda escrita posterior. Falha do journal rejeita a batida; falha posterior do Core desfaz o journal. O retorno `NULL` da trigger AFTER não altera o punch.
- Não há outbox de ponto reutilizada/inventada no Core, fila em memória, rede de sincronização ou sync cloud.
- Definer separado: `chefos_edge_attendance_writer`, `NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, sem memberships em nenhuma direção. Função `SECURITY DEFINER`, `search_path=pg_catalog`, objetos totalmente qualificados e sem SQL dinâmico.
- Writer tem somente USAGE do schema/sequência e INSERT na tabela, não é dono da tabela e não pode ler, alterar, apagar ou truncar eventos nem modificar punches do Core. RLS é habilitada/forçada com policy INSERT `source='LIVE'` para o writer.
- PUBLIC, autoridade de runtime Core e login Edge runtime não recebem acesso ao schema, tabela, sequência ou função. O runtime continua registrando batidas pela função autorizada do Core; não pode exportar payloads ou assumir a role writer.
- Reinstalação bloqueia brevemente INSERTs em punches, substitui a trigger/função atomicamente, recompõe ACLs mínimas e preserva eventos/counters. `lock_timeout=10s` limita espera de instalação/backfill. Uma role writer preexistente com flags/memberships inseguros causa `ATTENDANCE_JOURNAL_WRITER_UNSAFE`, sem normalização silenciosa. Schema/relações existentes precisam pertencer ao administrador instalador, e a função de captura ao writer; ownership estrangeiro causa `ATTENDANCE_JOURNAL_SCHEMA_UNSAFE`, sem adoção de objetos runtime.
- Administrador/bootstrap continua sendo raiz de confiança. Isto não impede adulteração por superuser, exclusão do cluster ou alteração de triggers por quem controla a máquina. Não trate ACLs/checksum como assinatura ou WORM.

## Evento v1 e privacidade

`id` estável: `attendance.punch.v1:<punchId>`, determinado pelo UUID original, independente do cursor e do momento do backfill.

Envelope: `id`, `version: 1`, `type: 'attendance.punch.created'`, `punchId`, `storeId`, `employeeId`, `action`, `occurredAt`, `sequence`, `journalSequence`, `recordedAt`, `source`, `payload`.

**Allowlist fechada do payload:** `punchId`, `storeId`, `employeeId`, `action`, `occurredAt`, `sequence`, `timezone`. Não usa `to_jsonb(NEW)` ou espalhamento de respostas Core. Não inclui PIN/hash de PIN, token, sessão/sessionId, enrollment secret, deviceId, request key, nome ou outros dados cadastrais.

`occurredAt` é o timestamp original do Core em UTC, mantendo seis casas de microsegundos; `recordedAt` indica captura/importação. `sequence` do Core e `journalSequence` são **strings bigint**, sem arredondamento JavaScript. São dados pessoais de jornada mesmo sem credenciais: proteger acesso, retenção e cópias locais.

`journalSequence` é cursor local crescente. A trigger mantém `pg_advisory_xact_lock(30103003)` até commit, serializando inserções do journal; assim uma transação posterior não publica um cursor maior enquanto um evento menor está pendente. Gaps após rollback são válidos. Transações longas podem atrasar outras batidas; manter comandos curtos. Não usar o cursor como relógio global ou protocolo cloud.

Backfill é administrativo, explícito e idempotente. Eventos importados recebem `source='BACKFILL'`; originais mantêm `source='LIVE'`. Ele usa o mesmo lock e acrescenta história no final do journal, sem fingir que foi observada em tempo real. Para ordem da jornada usar o `sequence` por empregado, não a ordem da importação. Uma nova execução sem novos punches históricos retorna zero.

## Backup local verificável

Formato JSON:

```text
{ format: 'chefos.edge.attendance-journal', version: 1, sha256,
  snapshot: { createdAt, count, lastJournalSequence, events } }
```

- Snapshot PostgreSQL `REPEATABLE READ READ ONLY`, todos os eventos visíveis, sem o limite de paginação de 1000 do reader.
- SHA-256 calculado sobre os bytes UTF-8 de `JSON.stringify(snapshot)`, sem newline. O digest inclui metadados do snapshot e eventos. Não é o hash dos bytes do arquivo externo completo.
- Arquivo temporário exclusivo no mesmo diretório, permissões `0600` e ACL explícita do usuário de serviço no Windows via `securePilotFile`; conteúdo sincronizado com `FileHandle.sync()`.
- Verificação do temporário; publicação por hard link sem overwrite; releitura/verificação do destino; limpeza do temporário em sucesso/falha. Destino existente causa `EEXIST` e permanece intacto.
- Verificador valida formato/version, checksum, allowlists fechadas, UUIDs, timestamp, bigint, correspondência envelope/payload, contagem, último cursor, ordem estrita e IDs sem repetição. Corrupção/truncamento é rejeitado; objetos com campos secretos adicionais também, mesmo com checksum recalculado.
- Caminhos precisam ser absolutos; URLs, relativos e UNC/`//host/share` explícitos são rejeitados antes do I/O. O parent deve escolher um diretório realmente local, protegido e existente; não fornecer paths vindos de requisições HTTP, volumes de rede mapeados ou diretórios/symlinks controlados por terceiros.
- Necessita filesystem com hard links (exercitado em Windows/NTFS). Falha sem fallback de overwrite se indisponível. Não oferece garantia de durabilidade da entrada de diretório contra queda de energia em todos os filesystems.

**Limites:** backup somente do journal, não backup completo/restauração do banco Core, credenciais, cadastros, policies ou correções; não implementa importação, restore, scheduler, criptografia ou cópia off-machine. SHA-256 identifica corrupção acidental, não autenticidade contra alguém capaz de reescrever arquivo e digest. Snapshot/verificação carregam eventos em memória; grandes instalações precisam de estratégia de streaming separada. O verificador não conhece punches omitidos antes da captura; instalar antes de admitir tráfego e decidir explicitamente sobre backfill.

## Evidência de testes

Runner Node 24 e PostgreSQL 17 nativo real, fixture exclusiva `.data/tmp/attendance-journal-*`, loopback `127.0.0.1:55436`, banco `chefos_edge_test_journal`. `openPilotDatabase` provisiona bootstrap/migrator/runtime separados; `seedPilot` fornece provas NATIVE **privadas**. Testes chamam `AttendanceRepository` e não reproduzem a regra de transição do Core. Credenciais não são impressas.

```bash
npm exec --yes --package=node@24 -- node --import tsx --test tests/attendance-journal.test.ts
npm exec --yes --package=node@24 -- node node_modules/typescript/bin/tsc --noEmit --target ES2023 --module NodeNext --moduleResolution NodeNext --strict --esModuleInterop --skipLibCheck --types node src/runtime/attendance-journal.ts tests/attendance-journal.test.ts
npm exec --yes --package=node@24 -- node --import tsx --test --test-concurrency=1 tests/*.test.ts
```

Execução final: journal **17 testes aprovados, zero falhas**; typecheck dos dois arquivos/dependências aprovado; regressão serial do workspace **70 testes aprovados, zero falhas**. O typecheck global ainda reportou `TS7022` em `tests/browser-flow.test.ts:142,144,151`, fora deste escopo e sem alterações aqui. Cobertura V8/Node do módulo TS: 98,80% linhas, 90,91% branches, 88,89% funções; isso não substitui a evidência SQL real.

Na execução concorrente da suíte houve timeout do shutdown nativo de 15s do helper compartilhado. A fixture deste journal agora verifica `pg_ctl status`, recupera somente essa falha com stop limitado do seu próprio cluster e não remove dados enquanto PostgreSQL estiver ativo; remoção tem retries finitos para locks de filesystem Windows. Nenhuma alteração no helper compartilhado foi feita.

RED observado antes das implementações: schema ausente; role já existente na reinstalação; autoridade insegura aceita; exports reader/backfill/backup ausentes; segunda transação terminando antes do commit da primeira; verificador aceitando payload extra com checksum recalculado; ACLs excessivas retidas; path relativo aceito. GREEN cobre esses comportamentos em PostgreSQL real.

Cobertura adicional: Core retry sem duplicação; ACLs de runtime/definer; rollback nas duas direções, sem state/audit residual; rejeições originais de transição/sequência; backfill sem reclassificar LIVE; microsegundos/bigint e paginação; backup sem overwrite/sem arquivo de runtime; checksum/truncamento/estrutura; exportação integral com mais de 1000 batidas reais sintéticas; persistência após stop/reopen e verificação com PostgreSQL parado.

Fixture para o servidor, fecha pools e remove somente o diretório que criou. Não há acesso produção, push/deploy ou aprovação jurídica de ponto. Linux e outras plataformas não foram executados; estes testes não homologam REP/Portaria 671, operação legal de ponto, restore completo ou integração de UI/HTTP do parent.
