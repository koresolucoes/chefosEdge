# ChefOS Edge · Realtime offline local

**Estado:** especificação para consolidar e homologar a base existente; sem novas execuções nativas.

## Não começar do zero

O Core já registra `/v1/stores/:storeId/realtime/events` e `/realtime/stream` com SSE, batches autorizados por domínio e cursor. Há `core_realtime.deliveries`, watermarks e projeção durável. `PostgresWakeups` usa conexão dedicada LISTEN/NOTIFY como aviso; as leituras autorizadas continuam sendo a fonte real. O Portal tem `RealtimeClient` por fetch streaming e `OperationChangeFeed` com backoff/fallback, dedupe, reconciliação e reabertura por foco/online/visibilidade.

Fontes: `.runtime/core/src/modules/realtime/{http/routes.ts,repository/realtime-repository.ts,repository/postgres-wakeups.ts}`; `.runtime/onboarding/portal/src/core/{realtime-client.ts,operation-change-feed.ts}`; migrations `0027`, `0028`, `0029`, `0042`, `0045`, `0046`.

Essa presença no código não é homologação LAN/Android nem prova de realtime contínuo da conta real. Os listeners atuais são loopback. O feed enumera orders, kds, cashier, reservations, requisitions, inventory e preparation; **ponto, RH e saúde/sync da Central não estão nesse enum e precisam de canais/contratos próprios**, caso aprovados.

## Topologia recomendada

```text
Comando HTTP do terminal → Core local → transação PostgreSQL confirmada
                                  → evento/journal durável
                                  → NOTIFY como aviso
                                  → SSE local autorizado → PDV / KDS / Caixa
```

Sem Supabase Realtime, internet, Redis cloud ou broker adicional no caminho crítico local. Manter SSE para atualizações servidor→cliente e HTTP idempotente para comandos; WebSocket só se surgir necessidade demonstrada que SSE não atende. Não usar NOTIFY, Map ou conexão ativa como armazenamento durável do evento.

## Contrato de retomada

- Cliente guarda o último cursor realmente aplicado no escopo unidade/domínio/identidade; mensagens repetidas não reexecutam negócio.
- O transporte pode fechar/reabrir periodicamente por desenho, sem anunciar falsa pane a cada encerramento normal. No Core atual, o stream é bounded e renova a conexão.
- `snapshot_required` implica leitura autorizada de snapshot, corte consistente e catch-up sem corrida. Não aplicar cegamente eventos antigos depois de substituir a fotografia.
- Queda do listener/NOTIFY não perde dados: reconciliação consulta o journal persistido. Cursor não precisa ser contíguo quando eventos são filtrados.
- Cursor do feed de UI **não é** cursor do conector cloud e não comprova replica sincronizada.
- Perda de sessão/role/grant fecha ou restringe canal; cada leitura mantém autorização. Credenciais em headers/cookies apropriados, nunca query string.
- Mudança de unidade/sessão limpa cache e cursor incompatíveis; editar uma venda não autoriza avançar cursor sem aplicar os dados necessários.

## Offline de verdade — limites

WAN fora + Edge/banco/grant válidos + cliente com LAN = atualizações locais sem cloud, após homologação desse caminho. Se o cliente perder a LAN ou o Edge cair, não há realtime com o servidor. Mostrar última atualização e modo sem conexão; cache local não se torna autoridade de venda.

O grant atual limita operação autorizada; SSE não contorna a validade nem substitui renovação assinada. Não prometer 24h ou offline indefinido.

## Instrumentação da Central

Estado por canal: conectado/reconectando/degradado/bloqueado, store/domínio, transporte, último cursor aplicado, idade da última mensagem/reconciliação, motivo seguro e número de retomadas. Dados de diagnóstico administrativo devem ser separados de notificações comerciais; sem dados pessoais nos frames por padrão.

## Homologação a executar somente após autorização

- Dois terminais na LAN: pedido no PDV chega ao KDS; produção/pagamento atualizam leitores corretos, com cloud bloqueada.
- Desligar e recuperar SSE; perder NOTIFY; reiniciar processo/banco; retomar cursor e snapshot vencido; duplicar/fragmentar frames.
- Abrir, fechar, suspender e retomar Android/navegador; mudança de IP; multiple tabs e sessão expirada.
- Medir latência, backlog e reconciliação sob carga representativa; definir SLO com medição, não inventar resultado ou disponibilidade.
- Remover autorização e confirmar isolamento por unidade/permissão em todas as leituras; fechar streams/conexões nativamente no cleanup.

[Android/LAN](05-android-e-lan.md) · [Cloud sync](03-sincronizacao-e-verificacao.md) · [Entrega](06-entrega-validacao.md).
