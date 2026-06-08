import * as vscode from 'vscode';
import * as http from 'http';
import * as path from 'path';

const OLLAMA_API = 'http://127.0.0.1:11434/api/generate';
const DEFAULT_MODEL = 'qwen2.5-coder:7b';

interface Message {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

interface ToolCall {
  type: 'read_file' | 'write_file' | 'delete_file' | 'list_files' | 'done';
  path?: string;
  content?: string;
}

const SYSTEM_PROMPT = `You are an autonomous coding agent embedded in VS Code. Your goal is to help users by reading, creating, modifying, and deleting files in their workspace.

You have access to the following tools via XML tags in your responses:

1. **read_file**: Read the contents of a file
   <read_file path="path/to/file.ts" />

2. **write_file**: Create or overwrite a file
   <write_file path="path/to/file.ts">
   file content here
   </write_file>

3. **delete_file**: Remove a file from the workspace
   <delete_file path="path/to/file.ts" />

4. **list_files**: See all files in the workspace
   <list_files />

5. **done**: Signal that you have completed the task
   <done />

IMPORTANT GUIDELINES:
- Always use absolute paths or paths relative to the workspace root
- Use forward slashes in paths (/) even on Windows
- After each tool call, you'll receive the result
- Always call <done /> when finished
- If you encounter an error, acknowledge it and adjust your approach
- Be concise and direct in your responses`;

async function getWorkspaceRoot(): Promise<vscode.Uri | null> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  return workspaceFolders && workspaceFolders.length > 0
    ? workspaceFolders[0].uri
    : null;
}

function resolvePath(filePath: string): vscode.Uri | null {
  const root = vscode.workspace.workspaceFolders?.[0];
  if (!root) return null;

  const normalized = filePath.replace(/\\/g, '/');
  if (normalized.startsWith('/')) {
    return vscode.Uri.joinPath(root.uri, normalized);
  }
  return vscode.Uri.joinPath(root.uri, normalized);
}

async function readFileContent(filePath: string): Promise<string> {
  const uri = resolvePath(filePath);
  if (!uri) throw new Error('No workspace root found');

  try {
    const data = await vscode.workspace.fs.readFile(uri);
    return new TextDecoder().decode(data);
  } catch {
    throw new Error(`Failed to read file: ${filePath}`);
  }
}

async function writeFileContent(filePath: string, content: string): Promise<void> {
  const uri = resolvePath(filePath);
  if (!uri) throw new Error('No workspace root found');

  try {
    const data = new TextEncoder().encode(content);
    await vscode.workspace.fs.writeFile(uri, data);
  } catch {
    throw new Error(`Failed to write file: ${filePath}`);
  }
}

async function deleteFileContent(filePath: string): Promise<void> {
  const uri = resolvePath(filePath);
  if (!uri) throw new Error('No workspace root found');

  try {
    await vscode.workspace.fs.delete(uri);
  } catch {
    throw new Error(`Failed to delete file: ${filePath}`);
  }
}

async function listWorkspaceFiles(): Promise<string> {
  try {
    const root = vscode.workspace.workspaceFolders?.[0];
    if (!root) return 'No workspace open';

    const files = await vscode.workspace.findFiles(
      '**/*',
      '**/node_modules/**'
    );

    if (files.length === 0) {
      return 'Workspace is empty or contains only hidden files.';
    }

    const fileList = files
      .map((f) =>
        f.fsPath
          .replace(root.uri.fsPath, '')
          .replace(/\\/g, '/')
          .replace(/^\//, '')
      )
      .sort()
      .join('\n');

    return `Files in workspace:\n${fileList}`;
  } catch {
    return 'Failed to list files';
  }
}

function parseToolCalls(text: string): ToolCall[] {
  const tools: ToolCall[] = [];

  // Parse read_file
  const readRegex = /<read_file\s+path="([^"]+)"\s*\/>/g;
  let match;
  while ((match = readRegex.exec(text)) !== null) {
    tools.push({ type: 'read_file', path: match[1] });
  }

  // Parse write_file
  const writeRegex = /<write_file\s+path="([^"]+)">([^<]*)<\/write_file>/gs;
  while ((match = writeRegex.exec(text)) !== null) {
    tools.push({
      type: 'write_file',
      path: match[1],
      content: match[2].trim(),
    });
  }

  // Parse delete_file
  const deleteRegex = /<delete_file\s+path="([^"]+)"\s*\/>/g;
  while ((match = deleteRegex.exec(text)) !== null) {
    tools.push({ type: 'delete_file', path: match[1] });
  }

  // Parse list_files
  if (/<list_files\s*\/>/g.test(text)) {
    tools.push({ type: 'list_files' });
  }

  // Parse done
  if (/<done\s*\/>/g.test(text)) {
    tools.push({ type: 'done' });
  }

  return tools;
}


class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'local-copilot.chatView';
  private view?: vscode.WebviewView;
  private conversationHistory: Message[] = [];
  private isProcessing = false;

  constructor(private readonly context: vscode.ExtensionContext) {}

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    context: vscode.WebviewViewResolveContext,
    token: vscode.CancellationToken
  ): void | Thenable<void> {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
    };

    webviewView.webview.html = this.getHtmlContent();

    webviewView.webview.onDidReceiveMessage(
      (message: any) => this.handleMessage(message),
      undefined,
      this.context.subscriptions
    );
  }

  private async handleMessage(message: any): Promise<void> {
    if (message.command === 'sendMessage') {
      let userContent = message.text.trim();

      if (!userContent || this.isProcessing) {
        return;
      }

      // Check for active selection and append as context
      const editor = vscode.window.activeTextEditor;
      if (editor && !editor.selection.isEmpty) {
        const selectedText = editor.document.getText(editor.selection);
        userContent += `\n\nContext Code:\n\`\`\`\n${selectedText}\n\`\`\``;
      }

      this.isProcessing = true;

      // Add user message to history and display
      this.conversationHistory.push({
        role: 'user',
        content: userContent,
      });

      this.view?.webview.postMessage({
        type: 'userMessage',
        content: userContent,
      });

      // Start the tool use loop
      await this.toolUseLoop();

      this.isProcessing = false;
      this.view?.webview.postMessage({ type: 'streamEnd' });
    } else if (message.command === 'insertCode') {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showErrorMessage('No active editor. Open a file first.');
        return;
      }

      await editor.edit((editBuilder) => {
        editBuilder.insert(editor.selection.active, message.content);
      });
    } else if (message.command === 'replaceSelection') {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showErrorMessage('No active editor. Open a file first.');
        return;
      }

      if (editor.selection.isEmpty) {
        vscode.window.showErrorMessage('No selection to replace. Select code first.');
        return;
      }

      await editor.edit((editBuilder) => {
        editBuilder.replace(editor.selection, message.content);
      });
    }
  }

  private async toolUseLoop(): Promise<void> {
    let continueLoop = true;

    while (continueLoop) {
      // Get next response from Ollama
      const response = await this.getOllamaResponse();

      // Display the response
      this.view?.webview.postMessage({
        type: 'assistantText',
        content: response,
      });

      // Add to history
      this.conversationHistory.push({
        role: 'assistant',
        content: response,
      });

      // Parse and execute tool calls
      const tools = parseToolCalls(response);

      if (tools.length === 0) {
        continueLoop = false;
        break;
      }

      let toolResults = '';

      for (const tool of tools) {
        if (tool.type === 'done') {
          continueLoop = false;
          break;
        }

        try {
          let result = '';

          switch (tool.type) {
            case 'read_file':
              result = await readFileContent(tool.path!);
              this.view?.webview.postMessage({
                type: 'toolExecution',
                tool: 'read_file',
                path: tool.path,
                success: true,
              });
              toolResults += `\n[Read file: ${tool.path}]\n${result}\n`;
              break;

            case 'write_file':
              await writeFileContent(tool.path!, tool.content!);
              this.view?.webview.postMessage({
                type: 'toolExecution',
                tool: 'write_file',
                path: tool.path,
                success: true,
              });
              toolResults += `\n[Wrote file: ${tool.path}]\n`;
              break;

            case 'delete_file':
              await deleteFileContent(tool.path!);
              this.view?.webview.postMessage({
                type: 'toolExecution',
                tool: 'delete_file',
                path: tool.path,
                success: true,
              });
              toolResults += `\n[Deleted file: ${tool.path}]\n`;
              break;

            case 'list_files':
              result = await listWorkspaceFiles();
              this.view?.webview.postMessage({
                type: 'toolExecution',
                tool: 'list_files',
                success: true,
              });
              toolResults += `\n[Listed files]\n${result}\n`;
              break;
          }
        } catch (error) {
          const errorMsg =
            error instanceof Error ? error.message : 'Unknown error';
          this.view?.webview.postMessage({
            type: 'toolExecution',
            tool: tool.type,
            path: tool.path,
            success: false,
            error: errorMsg,
          });
          toolResults += `\n[Error with ${tool.type}: ${errorMsg}]\n`;
        }
      }

      if (!continueLoop || toolResults) {
        // Only continue if tools were executed
        if (toolResults) {
          // Add tool results to history for next prompt
          this.conversationHistory.push({
            role: 'system',
            content: `Tool execution results:${toolResults}`,
          });
        } else {
          break;
        }
      }
    }
  }

  private getOllamaResponse(): Promise<string> {
    return new Promise((resolve) => {
      const payload = {
        model: DEFAULT_MODEL,
        prompt: this.buildPrompt(),
        stream: true,
      };

      const postData = JSON.stringify(payload);

      const options: http.RequestOptions = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      };

      const req = http.request(OLLAMA_API, options, (res) => {
        let fullResponse = '';
        let buffer = '';

        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf-8');
          let lines = buffer.split('\n');

          for (let i = 0; i < lines.length - 1; i++) {
            const line = lines[i].trim();
            if (line) {
              try {
                const data = JSON.parse(line);
                if (data.response) {
                  fullResponse += data.response;
                }
              } catch {
                // Silently skip malformed lines
              }
            }
          }

          buffer = lines[lines.length - 1];
        });

        res.on('end', () => {
          const line = buffer.trim();
          if (line) {
            try {
              const data = JSON.parse(line);
              if (data.response) {
                fullResponse += data.response;
              }
            } catch {
              // Silently skip malformed lines
            }
          }

          resolve(fullResponse);
        });
      });

      req.on('error', (error: NodeJS.ErrnoException) => {
        const errorMessage =
          error.code === 'ECONNREFUSED'
            ? 'Error: Cannot connect to Ollama. Is it running on http://127.0.0.1:11434?'
            : `Error: ${error.message}`;

        this.view?.webview.postMessage({
          type: 'error',
          content: errorMessage,
        });

        resolve('');
      });

      req.write(postData);
      req.end();
    });
  }

  private buildPrompt(): string {
    let prompt = SYSTEM_PROMPT + '\n\n';

    for (const msg of this.conversationHistory) {
      if (msg.role === 'system') {
        prompt += msg.content + '\n';
      } else if (msg.role === 'user') {
        prompt += `User: ${msg.content}\n`;
      } else if (msg.role === 'assistant') {
        prompt += `Assistant: ${msg.content}\n`;
      }
    }

    prompt += 'Assistant: ';
    return prompt;
  }

  private getHtmlContent(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Local Copilot</title>
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    body {
      display: flex;
      flex-direction: column;
      height: 100vh;
      background-color: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen,
        Ubuntu, Cantarell, sans-serif;
      font-size: 13px;
      line-height: 1.6;
    }

    #messageLog {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      scroll-behavior: smooth;
    }

    #messageLog::-webkit-scrollbar {
      width: 8px;
    }

    #messageLog::-webkit-scrollbar-track {
      background: transparent;
    }

    #messageLog::-webkit-scrollbar-thumb {
      background: var(--vscode-scrollbarSlider-background);
      border-radius: 4px;
    }

    #messageLog::-webkit-scrollbar-thumb:hover {
      background: var(--vscode-scrollbarSlider-hoverBackground);
    }

    .message {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 10px 12px;
      border-radius: 4px;
      word-wrap: break-word;
      white-space: pre-wrap;
      font-family: 'Courier New', monospace;
      font-size: 12px;
    }

    .message.user {
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      margin-left: 24px;
      border-radius: 6px;
    }

    .message.assistant {
      background-color: var(--vscode-editorWidget-background);
      color: var(--vscode-editor-foreground);
      margin-right: 8px;
      border-left: 3px solid var(--vscode-focusBorder);
      padding-left: 10px;
    }

    .message.error {
      background-color: var(--vscode-inputValidation-errorBackground);
      color: var(--vscode-inputValidation-errorForeground);
      border-left: 3px solid var(--vscode-inputValidation-errorBorder);
      padding-left: 10px;
    }

    .inputContainer {
      padding: 12px;
      border-top: 1px solid var(--vscode-panel-border);
      background-color: var(--vscode-editor-background);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    #messageInput {
      background-color: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border);
      border-radius: 4px;
      padding: 8px;
      font-family: inherit;
      font-size: 12px;
      resize: vertical;
      min-height: 60px;
      max-height: 200px;
      outline: none;
    }

    #messageInput:focus {
      border-color: var(--vscode-focusBorder);
      box-shadow: 0 0 0 1px var(--vscode-focusBorder);
    }

    #messageInput::placeholder {
      color: var(--vscode-input-placeholderForeground);
    }

    .buttonContainer {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    button {
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 4px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 0.2s;
      flex: 1;
    }

    button:hover {
      background-color: var(--vscode-button-hoverBackground);
    }

    button:active {
      background-color: var(--vscode-button-hoverBackground);
    }

    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    #clearBtn {
      background-color: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }

    #clearBtn:hover {
      background-color: var(--vscode-button-secondaryHoverBackground);
    }

    .emptyState {
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100%;
      color: var(--vscode-descriptionForeground);
      text-align: center;
      padding: 20px;
    }

    .message-wrapper {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .message-actions {
      display: flex;
      gap: 6px;
      margin-left: 0;
      margin-right: 8px;
      flex-wrap: wrap;
    }

    .action-btn {
      background-color: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      padding: 4px 10px;
      font-size: 11px;
      flex: 0 1 auto;
    }

    .action-btn:hover {
      background-color: var(--vscode-button-secondaryHoverBackground);
    }

    .tool-execution {
      background-color: var(--vscode-notebookCellHint-default);
      border-left: 3px solid var(--vscode-notebookCellInsertionIndicator-top);
      padding: 8px 10px;
      margin: 4px 0;
      border-radius: 3px;
      font-size: 11px;
    }

    .tool-execution.success {
      border-left-color: #4ec9b0;
      color: #4ec9b0;
    }

    .tool-execution.error {
      border-left-color: #f48771;
      color: #f48771;
    }
  </style>
</head>
<body>
  <div id="messageLog"></div>
  <div class="inputContainer">
    <textarea
      id="messageInput"
      placeholder="Ask me something... (Shift+Enter for new line, Enter to send)"
    ></textarea>
    <div class="buttonContainer">
      <button id="sendBtn">Send</button>
      <button id="clearBtn">Clear</button>
    </div>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    const messageLog = document.getElementById('messageLog');
    const messageInput = document.getElementById('messageInput');
    const sendBtn = document.getElementById('sendBtn');
    const clearBtn = document.getElementById('clearBtn');

    let isLoading = false;
    let currentAssistantMessageEl = null;

    function scrollToBottom() {
      messageLog.scrollTop = messageLog.scrollHeight;
    }

    function addMessage(role, content) {
      const messageEl = document.createElement('div');
      messageEl.className = \`message \${role}\`;
      messageEl.textContent = content;
      messageLog.appendChild(messageEl);
      scrollToBottom();
      return messageEl;
    }

    function addAssistantMessageWithActions(content) {
      const wrapper = document.createElement('div');
      wrapper.className = 'message-wrapper';

      const messageEl = document.createElement('div');
      messageEl.className = 'message assistant';
      messageEl.textContent = content;

      const actionsEl = document.createElement('div');
      actionsEl.className = 'message-actions';

      const insertBtn = document.createElement('button');
      insertBtn.className = 'action-btn';
      insertBtn.textContent = 'Insert at Cursor';
      insertBtn.addEventListener('click', () => {
        const text = messageEl.textContent;
        vscode.postMessage({
          command: 'insertCode',
          content: text,
        });
      });

      const replaceBtn = document.createElement('button');
      replaceBtn.className = 'action-btn';
      replaceBtn.textContent = 'Replace Selection';
      replaceBtn.addEventListener('click', () => {
        const text = messageEl.textContent;
        vscode.postMessage({
          command: 'replaceSelection',
          content: text,
        });
      });

      actionsEl.appendChild(insertBtn);
      actionsEl.appendChild(replaceBtn);

      wrapper.appendChild(messageEl);
      wrapper.appendChild(actionsEl);
      messageLog.appendChild(wrapper);
      scrollToBottom();

      return messageEl;
    }

    function addToolExecution(tool, path, success, error) {
      const toolEl = document.createElement('div');
      toolEl.className = \`tool-execution \${success ? 'success' : 'error'}\`;

      if (success) {
        toolEl.textContent = \`✓ \${tool}\${path ? ' (' + path + ')' : ''}\`;
      } else {
        toolEl.textContent = \`✗ \${tool}: \${error}\`;
      }

      messageLog.appendChild(toolEl);
      scrollToBottom();
    }

    function addErrorMessage(content) {
      const messageEl = document.createElement('div');
      messageEl.className = 'message error';
      messageEl.textContent = content;
      messageLog.appendChild(messageEl);
      scrollToBottom();
      return messageEl;
    }

    function sendMessage() {
      const text = messageInput.value.trim();
      if (!text || isLoading) return;

      isLoading = true;
      sendBtn.disabled = true;
      messageInput.disabled = true;

      vscode.postMessage({
        command: 'sendMessage',
        text: text,
      });

      messageInput.value = '';
      messageInput.focus();
    }

    function clearConversation() {
      messageLog.innerHTML = '';
      isLoading = false;
      sendBtn.disabled = false;
      messageInput.disabled = false;
      messageInput.focus();
      currentAssistantMessageEl = null;
    }

    sendBtn.addEventListener('click', sendMessage);
    clearBtn.addEventListener('click', clearConversation);

    messageInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    window.addEventListener('message', (event) => {
      const message = event.data;

      switch (message.type) {
        case 'userMessage':
          addMessage('user', message.content);
          currentAssistantMessageEl = null;
          break;

        case 'assistantText':
          currentAssistantMessageEl = addAssistantMessageWithActions(message.content);
          break;

        case 'streamToken':
          if (!currentAssistantMessageEl) {
            currentAssistantMessageEl = addAssistantMessageWithActions(message.content);
          } else {
            currentAssistantMessageEl.textContent += message.content;
          }
          scrollToBottom();
          break;

        case 'toolExecution':
          addToolExecution(
            message.tool,
            message.path,
            message.success,
            message.error
          );
          break;

        case 'streamEnd':
          currentAssistantMessageEl = null;
          isLoading = false;
          sendBtn.disabled = false;
          messageInput.disabled = false;
          messageInput.focus();
          break;

        case 'error':
          addErrorMessage(message.content);
          currentAssistantMessageEl = null;
          isLoading = false;
          sendBtn.disabled = false;
          messageInput.disabled = false;
          messageInput.focus();
          break;
      }
    });

    messageInput.focus();
  </script>
</body>
</html>`;
  }
}

export function activate(context: vscode.ExtensionContext) {
  const provider = new ChatViewProvider(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      ChatViewProvider.viewType,
      provider,
      {
        webviewOptions: {
          retainContextWhenHidden: true,
        },
      }
    )
  );
}

export function deactivate() {}
