export const PS_EXECUTABLES = `
    1     0 /sbin/launchd
  880     1 -zsh
  893     1 -zsh
62620   880 claude
65758 62620 flaio
 3257 62620 /bin/zsh
 3300  3257 claude
 3400 62620 node
 3500 62620 caffeinate
48332     1 /Applications/Claude.app/Contents/MacOS/Claude
48406 48332 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)
49747 48332 /Applications/Claude.app/Contents/Helpers/disclaimer
49748 49747 /Users/dev/Library/Application Support/Claude/claude-code/2.1.353/0000/claude.app/Contents/MacOS/claude
49884 49748 flaio
19988   893 flaio
20005 19988 /Users/dev/.local/bin/claude
20109 20005 flaio
20200 20005 /Users/dev/.local/bin/claude
79254 19988 /Users/dev/.local/bin/claude
 5000   880 node
 5200     1 /Users/dev/.vscode/extensions/openai.chatgpt-1.0.0/bin/macos-x86_64/codex
 5300   880 /opt/homebrew/bin/codex
 6000  9999 claude
`;

export const PS_COMMANDS = `
    1 /sbin/launchd
  880 -zsh
  893 -zsh
62620 claude
65758 flaio
 3257 /bin/zsh -c source /Users/dev/.claude/shell-snapshots/snapshot-zsh-abc.sh 2>/dev/null || true && eval 'claude -p "summarise the diff"'
 3300 claude -p summarise the diff
 3400 node /Users/dev/.claude/plugins/cache/example/claude-mcp/1.0.0/dist/server.js
 3500 caffeinate -i -t 300
48332 /Applications/Claude.app/Contents/MacOS/Claude
48406 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer) --type=renderer --user-data-dir=/Users/dev/Library/Application Support/Claude
49747 /Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- /Users/dev/Library/Application Support/Claude/claude-code/2.1.353/0000/claude.app/Contents/MacOS/claude --args-from-env
49748 /Users/dev/Library/Application Support/Claude/claude-code/2.1.353/0000/claude.app/Contents/MacOS/claude --args-from-env
49884 flaio
19988 flaio
20005 /Users/dev/.local/bin/claude --session-id 00000000-0000-4000-8000-000000000001 --permission-mode default
20109 flaio
20200 /Users/dev/.local/bin/claude --print --agent explorer
79254 /Users/dev/.local/bin/claude --model sonnet --append-system-prompt team memory
 5000 node /usr/local/bin/gemini
 5200 /Users/dev/.vscode/extensions/openai.chatgpt-1.0.0/bin/macos-x86_64/codex app-server
 5300 /opt/homebrew/bin/codex
 6000 claude --resume
`;
