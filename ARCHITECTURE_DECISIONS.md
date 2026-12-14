# Captura de sessões do Codex

O addon lê a trilha de sessões da CLI e do Desktop diretamente no sistema de arquivos. A pasta é configurável por workspace. A integração opera sem credenciais e sem rede.

A varredura descobre JSONL em subpastas, verifica o `mtime` antes de abrir cada arquivo e reutiliza o resultado enquanto tamanho e data de modificação permanecem iguais. O parser valida cada entrada com Zod. Linhas incompletas, como a última linha de um arquivo em uso, ficam disponíveis para a próxima leitura.

O ID da conversa vem de `session_meta.id`. O parser extrai o primeiro pedido de usuário para o título, identifica pedidos espelhados pelo conteúdo e pela proximidade temporal e ignora subagentes que usam um histórico herdado. Projetos vêm de `cwd`, modelos de `turn_context` ou `token_usage_record`, comandos de `CommandExecution` e arquivos dos registros estruturados de execução, alterações e argumentos de ferramentas. O histórico guarda trechos de pedidos e caminhos de arquivo relativos ao projeto quando possível.

Cada bloco agrupa interações próximas em uma data local, com duração entre os timestamps observados. O ID combina conversa e início, e o grupo da interface usa o ID da conversa. O bloco em andamento usa o prefixo `live-`. Ao fechar a janela de inatividade, o ID definitivo substitui a representação temporária no Observar. A duração representa um intervalo observado, sem certificação de tempo trabalhado.

O ciclo de captura inicia com a ativação do addon e grava os blocos concluídos em lotes por workspace e data via `core.observer.appendTimeline`. O dia anterior também é verificado para fechar blocos que chegam ao fim após a meia-noite. O armazenamento local do core deduplica por ID. Uma gravação que falha por erro temporário pode ser repetida na próxima varredura. O modal usa exclusivamente os metadados do item exibido.
