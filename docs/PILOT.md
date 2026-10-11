# ChefOSEdge — piloto aprovado

## Decisões do responsável

Edge é o servidor operacional principal da unidade. MVP: PDV, KDS, ponto e caixa; interface oficial ChefOS disponível localmente. Windows/Linux e um dia de operação sem nuvem continuam requisitos.

## Limite de execução desta etapa

Desenvolvimento e testes locais, com dados sintéticos identificados e PostgreSQL real isolado. Nenhuma produção, pagamento eletrônico real, emissão fiscal, publicação de fontes privadas ou alteração do Core/Portal original está autorizada por esta etapa.

Core fixado em `7c580613fb3bdd0b486d2665d73e02ed4506a549`; Portal fixado em `55bd7ba8f821e737388cfd85df15d627c0809129`. Clones privados e seus builds ficam ignorados em `.runtime/`/cache; não são conteúdo do repositório público Edge.

## Aceite do incremento

Instância local reutilizando Core e PostgreSQL com credencial de runtime restrita; PDV/KDS/ponto/caixa usando comandos reais e persistência; interface local oficial; teste de retry e restart. Grants, vínculo com cloud, sync financeiro, TLS LAN, serviços/instaladores e janela offline integral precisam de implementação/homologação específica e não serão apresentados como prontos se não forem executados.
