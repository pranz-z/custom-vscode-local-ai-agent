# Local Copilot – VS Code Extension

A native sidebar chat panel powered by a local Ollama instance. Stream AI-generated responses directly into your editor with zero external dependencies.

## Prerequisites

- **Node.js** 16+ and npm
- **Ollama** running locally on `http://127.0.0.1:11434`
- **qwen2.5-coder:7b** model pulled in Ollama (or adjust the default in `src/extension.ts`)

## Quick Start

### 1. Install Dependencies

```bash
npm install
```

### 2. Compile TypeScript

```bash
npm run compile
```

### 3. Launch Extension in Debug Mode

Press `F5` in VS Code, or run:

```bash
npm run watch
```

Then open the VS Code Extension Development Host window.

### 4. Open the Sidebar

Click the **robot icon** (`$(robot)`) in the Activity Bar on the left, then select **Chat** from the **Local Copilot** panel.

## Usage

1. Type your question or code request in the textarea.
2. Press **Enter** (or click **Send**).
3. Watch responses stream in real-time from Ollama.
4. Use **Clear** to reset the conversation.

## File Structure

```
.
├── package.json            # Extension metadata & config
├── tsconfig.json          # TypeScript config
├── src/
│   └── extension.ts       # Main extension + WebviewViewProvider
└── out/                   # Compiled JavaScript (generated)
```

## Key Features

- **Streaming Response**: Tokens arrive live as Ollama generates them
- **Native Theming**: UI respects VS Code's current color scheme
- **Error Handling**: Graceful fallback if Ollama is unavailable
- **Conversation History**: Maintains message context in memory
- **Zero External Deps**: Uses Node's native `http` module

## Customization

### Change the Model

Edit `src/extension.ts`, line 8:

```typescript
const DEFAULT_MODEL = 'your-model:tag';
```

Then recompile (`npm run compile`).

### Change Ollama Endpoint

Edit line 5:

```typescript
const OLLAMA_API = 'http://your-host:port/api/generate';
```

## Development

- **Watch mode**: `npm run watch` — auto-recompile on file changes
- **Lint**: `npm run lint`
- **Package**: `npm run package` — creates a `.vsix` file for distribution

## License

MIT
