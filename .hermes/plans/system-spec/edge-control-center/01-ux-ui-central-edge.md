# ChefOS Edge · UX/UI da Central Edge

**Estado:** especificação proposta; não é uma interface já implementada. [Estado real](00-estado-atual.md).

## Direção visual

Transformar o launcher em uma entrada discreta para uma **Central Edge**, reutilizando Angular, tokens e componentes do Portal. Não introduzir uma segunda aplicação React/Next nem reconstruir o PDV do zero.

A captura do launcher mostra poucos atalhos e um único estado “Pronto”; não separa nuvem, banco, feed, fila e autorização. O assistente tem cartões longos e aparência verde independente do laranja do Portal. As capturas do PDV mostram área operacional, pedido e ações já existentes: melhorar a hierarquia e adicionar um status discreto, não encher a venda de ferramentas administrativas.

- Console com superfícies neutras, laranja ChefOS nas ações primárias, bordas e sombras leves; tema claro/escuro coerente com Portal.
- Reutilizar tokens `--font-sans`, `--font-display`, `--space-*`, `--radius-control`, `--radius-surface`, `--color-*` e tamanhos dos controles em `.runtime/onboarding/portal/src/styles/`.
- Fontes, ícones, logo e demais assets servidos localmente; sem CDN ou Google Fonts em tempo de uso offline. Preservar o empacotamento privado do branding.
- Não declarar conformidade de contraste ainda: validar combinações finais para WCAG AA, foco, teclado e leitor de tela. Cor sempre acompanhada de texto/ícone.
- Controles principais adequados a toque; alvo proposto de 48 CSS px, sem reduzir áreas acionáveis no mobile. Movimento discreto e reduced-motion.

## Navegação

1. Visão geral.
2. Conexões.
3. Sincronização — fila, execuções, verificações e conflitos.
4. Dispositivos — rede local e, futuramente, Android.
5. Saúde e diagnóstico.
6. Backups — distinguir journal de ponto de backup integral ainda não entregue.
7. Configurações — unidade, endpoint permitido, credenciais protegidas, horário e política.

Atalhos PDV / KDS / Caixa / Ponto continuam visíveis e não dependem de nuvem. Launcher fica fino: abrir Central/Operação e mostrar estado básico; migrar tecnologia de desktop é uma decisão futura, não requisito desta fase.

## Wireframe conceitual, sem métricas fictícias

```text
CHEFOS EDGE                      Empresa / Unidade             Ajuda
Servidor local: [estado]    Nuvem: [estado]    Autorização: [estado]

[Visão geral] [Conexões] [Sincronização] [Dispositivos] [Saúde]

Operação local               Conexão cloud                  Realtime local
Core / Banco / Portal        Último contato confirmado      Canal / atraso / cursor

Pendências                   Última confirmação cloud      Validade offline
Quantidade real ou “—”       Nunca / data e escopo          Data assinada / bloqueio

[Testar conexões] [Reconectar nuvem] [Sincronizar agora] [Verificar sincronização]

Execuções recentes / divergências / incidentes com próximo passo seguro

[Abrir PDV] [Abrir KDS] [Abrir Caixa] [Abrir Ponto]
```

Todos os valores vêm de contratos reais. “— / Não configurado / Não avaliado” é obrigatório quando não existe conector ou medição. Não mostrar “0 pendentes”, “100% sincronizado” ou “Última sync agora” por padrão.

## Ações e suas diferenças

| Ação | Comportamento | Nunca fazer |
|---|---|---|
| Testar conexões | Diagnóstico bounded de Core/banco/TLS/endpoint permitido e autorização | Escrever negócio ou solicitar URL arbitrária |
| Reconectar feed local | Reabrir SSE e reconciliar snapshot/cursor autorizado | Reenviar venda ou zerar histórico de sync |
| Reconectar nuvem | Restabelecer canal autenticado e health da integração | Reiniciar PG/Core porque a internet caiu |
| Sincronizar agora | Criar execução idempotente com direções e corte visíveis | Apagar fila, criar outro writer ou fingir sync com download de bundle |
| Verificar sincronização | Comparar recibos/manifests no mesmo corte, sem reaplicar negócio | Usar só contagem de linhas ou indicador de internet |
| Reprocessar falhas | Repetir somente itens selecionados e retryable, preservando IDs | Regenerar idempotency keys ou descartar fatos rejeitados |

Uma ação assíncrona retorna identificador/estado, progresso por etapa, itens confirmados, falhas e última atividade. Não manter uma barra percentual falsa quando o denominador ainda é desconhecido. Duplo clique converge para a mesma execução; timeout do navegador não cancela um batch já confirmado.

## Estados que o operador entende

- “Sem nuvem — operação local ativa” quando somente WAN falhou e Core/grant/Edge estão válidos.
- “Servidor local indisponível — venda não confirmada” quando o dispositivo perdeu Edge/LAN.
- “Atualizações locais atrasadas — tentando recuperar” para feed degradado, com última atualização confiável.
- “Autorização offline vence em …” / “Autorização vencida” sem autoextensão; operações bloqueadas conforme contrato.
- “Conector não configurado” quando sync não está habilitado, independentemente de internet.
- “Pendências confirmadas localmente aguardando nuvem” para fatos já persistidos no Edge; não confundir com comando de resultado desconhecido.

No PDV/KDS/caixa/ponto: badge persistente e pequeno abre detalhes. Não cobrir ações críticas com toast repetitivo, modal automático ou página de carregamento na queda da WAN. Estado vazio, erro e carregamento não podem competir na mesma área.

## Segurança e roles

Operador pode ver saúde operacional resumida. Gestão de sync, configuração, diagnóstico detalhado e dispositivos exige capacidade administrativa local verificada e auditoria; essa capacidade **ainda precisa ser definida**, pois a gestão humana atual é desabilitada. Não inventar sessão de gestão, PIN mestre ou copiar cookie cloud.

Encerrar/reiniciar servidor é ação separada de reconectar; exige confirmação, identificação de operações pendentes e parada nativa comprovada. Não criar auto-restart por erro cloud. Logs/exportações removem PINs, hashes de PIN, tokens, connection strings, códigos de pareamento e dados pessoais desnecessários.

## Aceitação visual futura

Layouts desktop/mobile, temas, estados carregando/vazio/erro/bloqueado, teclado, foco, leitor de tela, zoom e offline. Ações indisponíveis explicam o motivo; sem APIs reais os controles de sync permanecem desabilitados. Validar screenshots de jornada operacional, não só a tela inicial.
