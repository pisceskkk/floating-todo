const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
}

export function openAgentSettings(store, onBack = null) {
  const overlay = document.createElement('div');
  overlay.className = 'overlay sync-overlay';
  overlay.innerHTML = `<div class="settings sync-settings">
    <div class="sheet-header">
      ${onBack ? '<button type="button" class="icon-btn sm" data-agent-back aria-label="返回设置">‹</button>' : ''}
      <h2>AI Agent 与 CLI 接入</h2>
      <button type="button" class="icon-btn sm" data-agent-close aria-label="关闭">×</button>
    </div>
    <p class="sync-help">让本机 AI Agent（Claude Desktop、Claude Code、Cursor、Antigravity 等）通过 MCP 或命令行直接查看和安排你的待办事项，无需打开端口。</p>
    <section class="settings-group">
      <h3>命令行工具（CLI）</h3>
      <p class="sync-help" data-agent-cli-status>正在检测命令行状态…</p>
      <button type="button" class="data-btn" data-agent-install-cli>安装命令行工具（floating-todo）</button>
      <p class="sync-help" data-agent-path-hint hidden></p>
    </section>
    <section class="settings-group">
      <h3>MCP 接入配置</h3>
      <p class="sync-help">将下方配置添加到任意支持 stdio MCP 的客户端，或点击下方按钮一键写入：</p>
      <pre class="agent-code" data-agent-mcp-json></pre>
      <div class="sync-actions">
        <button type="button" class="link-btn" data-agent-copy-json>复制 MCP JSON</button>
        <button type="button" class="link-btn" data-agent-copy-cc>复制 Claude Code 命令</button>
      </div>
      <div class="agent-clients" data-agent-clients></div>
    </section>
    <section class="settings-group">
      <h3>数据库路径</h3>
      <p class="sync-help" data-agent-db-path style="word-break:break-all"></p>
    </section>
    <p class="sync-error" data-agent-message role="alert"></p>
  </div>`;
  document.body.append(overlay);

  const msgEl = overlay.querySelector('[data-agent-message]');
  const setMessage = (text, isOk = false) => {
    msgEl.textContent = text;
    msgEl.style.color = isOk ? 'var(--accent, #2563eb)' : '';
  };

  let status = null;
  let busy = false;

  function renderStatus(s) {
    status = s;
    const cliStatus = overlay.querySelector('[data-agent-cli-status]');
    const installBtn = overlay.querySelector('[data-agent-install-cli]');
    const hintEl = overlay.querySelector('[data-agent-path-hint]');

    if (!s.binaryFound) {
      cliStatus.textContent = '未检测到内置 floating-todo-cli 程序（开发模式请先运行 CLI 构建）。';
      installBtn.disabled = true;
    } else if (s.installedPath) {
      cliStatus.textContent = s.inPath
        ? `已安装到 PATH：${s.command}（${s.installedPath}）`
        : `已安装到：${s.installedPath}`;
      installBtn.disabled = false;
      installBtn.textContent = '重新安装 / 修复命令行工具';
    } else {
      cliStatus.textContent = `已内置 CLI（${s.binaryPath}），尚未安装到命令行 PATH。`;
      installBtn.disabled = false;
      installBtn.textContent = '一键安装命令行工具（floating-todo）';
    }

    if (s.pathHint) {
      hintEl.hidden = false;
      hintEl.textContent = s.pathHint;
    } else {
      hintEl.hidden = true;
    }

    overlay.querySelector('[data-agent-mcp-json]').textContent = s.mcpConfigJson || '';
    overlay.querySelector('[data-agent-db-path]').textContent = s.dbPath || '';

    const clientsWrap = overlay.querySelector('[data-agent-clients]');
    clientsWrap.innerHTML = (s.clients || []).map(c => `
      <div class="set-row">
        <span>${esc(c.name)} ${c.configured ? '<span class="set-muted">（已配置）</span>' : ''}</span>
        <button type="button" class="link-btn" data-agent-install-mcp="${esc(c.id)}">${c.configured ? '更新配置' : '一键写入'}</button>
      </div>
    `).join('');
  }

  async function refresh() {
    if (!store.native) {
      setMessage('CLI / MCP 接入仅在桌面端应用中可用');
      overlay.querySelector('[data-agent-cli-status]').textContent = '当前为浏览器预览模式';
      overlay.querySelector('[data-agent-install-cli]').disabled = true;
      return;
    }
    try {
      const s = await store.invoke('agent_cli_status');
      renderStatus(s);
    } catch (error) {
      setMessage(String(error?.message || error));
    }
  }

  overlay.addEventListener('click', async (e) => {
    if (e.target === overlay || e.target.closest('[data-agent-close]')) {
      overlay.remove();
      return;
    }
    if (e.target.closest('[data-agent-back]')) {
      overlay.remove();
      onBack?.();
      return;
    }
    if (e.target.closest('[data-agent-copy-json]') && status?.mcpConfigJson) {
      try {
        await copyText(status.mcpConfigJson);
        setMessage('已复制 MCP 配置 JSON', true);
      } catch {
        setMessage('复制失败，请手动选中复制');
      }
      return;
    }
    if (e.target.closest('[data-agent-copy-cc]') && status?.claudeCodeCommand) {
      try {
        await copyText(status.claudeCodeCommand);
        setMessage('已复制 Claude Code 接入命令', true);
      } catch {
        setMessage('复制失败');
      }
      return;
    }
    if (e.target.closest('[data-agent-install-cli]') && !busy) {
      busy = true;
      setMessage('正在安装命令行工具…', true);
      try {
        const next = await store.invoke('agent_install_cli');
        renderStatus(next);
        setMessage('命令行工具已安装，可直接使用 floating-todo', true);
      } catch (error) {
        setMessage(String(error?.message || error));
      } finally {
        busy = false;
      }
      return;
    }
    const mcpBtn = e.target.closest('[data-agent-install-mcp]');
    if (mcpBtn && !busy) {
      const client = mcpBtn.dataset.agentInstallMcp;
      busy = true;
      setMessage('正在写入 MCP 配置…', true);
      try {
        const res = await store.invoke('agent_install_mcp', { client });
        await refresh();
        setMessage(`已写入 ${res.configPath}，重启客户端后生效`, true);
      } catch (error) {
        setMessage(String(error?.message || error));
      } finally {
        busy = false;
      }
    }
  });

  refresh();
}
