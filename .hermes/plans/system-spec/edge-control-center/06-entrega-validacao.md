# ChefOS Edge · Fases, validação e aprovações

**Estado:** roadmap proposto, não ordem de execução automática. Todas as correções anteriores estão congeladas; a rodada adicional autorizada terminou.

## Fases recomendadas

| Fase | Entrega | Gate antes de avançar |
|---|---|---|
| F0 · Foundation | Investigar causas restantes, decidir política temporal/autoridade administrativa e escopo bounded de correção | Nova autorização; reproduções adequadas; revisão independente e suíte integral sem mascarar falhas |
| F1 · Central Edge | UX consistente, estado real, atalhos, teste de conexão e reconexão por alvo | APIs/capabilities reais, sem indicadores fictícios; ações protegidas; offline assets e acessibilidade |
| F2 · Realtime local | Consolidar SSE existente, reconciliação e observabilidade | Provas multi-cliente locais sem cloud, permissões/grant, restart e recovery de cursor |
| F3 · Sync manual | Outbox/inbox/recibos, manual run, checagem, retries e quarentena | Ambiente cloud de testes aprovado; idempotência, autoridade, perda de ACK, crash e cortes consistentes |
| F4 · LAN/Android | Gateway confiável, pareamento/descoberta e clientes móveis | Estratégia TLS/roles aprovada; repo Android inspecionado; teste físico sem WAN, sem split-brain |
| F5 · Distribuição | EXE privado atualizado, boot/serviço, backup/restore integral conforme escopo | Todos os gates relevantes + instalação/upgrade/dados preservados; nenhuma GUI encerrada sem consentimento |

Vínculo real de teste/Matriz requer endpoint em ambiente de testes aprovado e prova da importação real; não é resolvido por F1. O visual pode ser especificado enquanto F0 está aberto, mas nenhum protótipo/subset libera operação comercial.

## Arquivos prováveis em futuras mudanças — não editados por este plano

- Edge: `src/cloud/{setup-page,assistant,server,runtime,grant,database}.ts`, `src/runtime/{desktop-lifecycle,pilot-server,ingress,tls,core-app}.ts`, `src/portal/server.ts`, `src/server.ts`.
- Novos domínios propostos: `src/admin/`, `src/connectivity/`, `src/sync/`, `src/lan/` e testes próprios. São locais sugeridos, não arquivos já existentes.
- Portal worktree privado: `.runtime/onboarding/portal/src/core/`, `src/styles/`, `src/core/{realtime-client,operation-change-feed}.ts`; console integrado à navegação existente.
- Core: feature worktree privado `.runtime/onboarding/core`; novas migrations/contratos de recepção e autoridade quando necessários. **Nunca editar baseline `.runtime/core` nem migrations históricas.**
- Desktop: `packaging/windows/ChefOSEdge.cs` e testes do launcher somente em etapa de distribuição aprovada.
- Android: paths a definir após localizar/inspecionar o repo real. Não inventar Kotlin/React Native já adotado.

## Matriz de validação mínima futura

1. Foundation: observer outage + rollback/maior amostra + restart, PostgreSQL real quando alegado; lock/nonce/expiração; parada bounded com causa original e confirmação nativa de recursos. Testes positivos não substituem failure paths.
2. UX: tela atualizada com status/capabilities reais; claro/escuro, desktop/touch, foco/teclado/leitor/contraste, states e botão duplo/timeout; nada depende de CDN.
3. Local: PDV→KDS→pagamento local→caixa, ponto sem clock-in automático, reinício sem duplicação, cloud bloqueada e grant válido.
4. Sync: batch e run repetidos, ACK perdido, concorrência, crash antes/depois de commit, novo dado após corte, payload/version/tenant/epoch inválidos, divergência em quarentena sem perda financeira.
5. Realtime: perder SSE/NOTIFY, fallback, frames duplicados/fragmentados, snapshot requerido, troca de sessão/unidade, revogação/grant e recursos fechados.
6. LAN/Android: hostname/certificado/mDNS malicioso, dois nodes, Wi-Fi/energia/Edge indisponíveis, app suspenso, DHCP, trust rotation e isolamento de role.
7. Recovery: fila não enviada, backup/restore integral, node antigo retornando, disco cheio e upgrade. Backup de journal sozinho não protege todo o restaurante.

Resultados deverão ter escopo, código/ambiente versionados, inventário e totais reconciliados, logs/exit/cleanup reais. Manter suplementos sobrepostos separados e preservar falhas baseline explicitamente; 66/67 Core unit com EPERM anterior não vira 67 pass por planejamento.

## Decisões confirmadas, recomendações e pendências

**Confirmado pelo usuário:** Edge como servidor principal local; melhorar visual e ferramentas; reconexão, sync manual, verificação, realtime offline; Android conectado ao servidor local como evolução futura.

**Recomendação:** manter stack Core/Fastify/PostgreSQL/Angular; console único; SSE existente; operação onsite sempre escrita pelo Edge; cloud replica/gestão por domínio, não multi-master; não introduzir brokers/frameworks novos para o MVP.

**Pendente de aprovação/descoberta:** prazo offline comercial e modelo temporal seguro; capacidade administrativa local; ambiente/credenciais test-only para novo receptor cloud; política de equipe/catalogue updates; estratégia LAN/TLS e repo Android; quantidade de terminais/carga, SLO, RPO/RTO e prioridade comercial de cada fase.

Este pedido permite especificar a evolução. Não equivale a autorizar outra rodada de fixes, nova reprodução PostgreSQL nativa, deploy, commit, push, instalação, compra/serviço externo ou mudança de cadastro cloud. Para F0, obter autorização explícita com escopo antes de executar; não reabrir automaticamente a quarta tentativa.

[Estado](00-estado-atual.md) · [UI](01-ux-ui-central-edge.md) · [Reconexão](02-conectividade-reconexao.md) · [Sync](03-sincronizacao-e-verificacao.md) · [Realtime](04-realtime-local.md) · [Android](05-android-e-lan.md).
