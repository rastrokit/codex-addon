# Codex para Rastro

O addon mostra sessões locais do Codex no **Observar**. A leitura é offline e usa os JSONL em `~/.codex/sessions`.

Nas configurações do Observar, escolha a pasta de sessões, habilite a captura e ajuste a janela de inatividade. O padrão é 15 minutos. Até três minutos de atividade recente, o bloco aparece como **Ao vivo**. Após fechar a janela, ele é gravado no histórico local.

O detalhe mostra trechos dos pedidos, projetos, ações, arquivos e o modelo encontrado no log. Esses trechos passam a fazer parte do histórico local do workspace.

## Desenvolvimento

Requer Node.js, Corepack e Rastro com API do SDK 0.20.0 ou superior.

```powershell
corepack yarn install
corepack yarn build
corepack yarn typecheck
corepack yarn lint:fix
corepack yarn test
corepack yarn validate
```

A fixture de teste reproduz estruturas observadas em arquivos locais reais, com texto, caminhos, identificadores e timestamps sintéticos.
