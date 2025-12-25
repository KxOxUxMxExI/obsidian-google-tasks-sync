var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// main.ts
var main_exports = {};
__export(main_exports, {
  default: () => GoogleTasksSyncPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian = require("obsidian");
var DEFAULT_SETTINGS = {
  googleClientId: "",
  googleClientSecret: "",
  googleAccessToken: "",
  googleRefreshToken: "",
  enabledForDailyNotes: true,
  autoRefresh: true,
  refreshInterval: 60,
  taskListId: "@default",
  tasksHeading: "### Task",
  dailyNoteFolder: ""
};
var GoogleTasksSyncPlugin = class extends import_obsidian.Plugin {
  constructor() {
    super(...arguments);
    this.authCallbackUrl = "";
    this.refreshIntervalId = null;
    this.currentFile = null;
    this.isSyncing = false;
  }
  // 無限ループ防止用フラグ
  async onload() {
    await this.loadSettings();
    this.addCommand({
      id: "insert-google-tasks",
      name: "Google Tasks\u3092\u633F\u5165",
      callback: () => {
        this.insertTasks();
      }
    });
    this.addCommand({
      id: "authenticate-google-tasks",
      name: "Google\u30A2\u30AB\u30A6\u30F3\u30C8\u3067\u8A8D\u8A3C (Tasks)",
      callback: () => {
        this.authenticate();
      }
    });
    this.addSettingTab(new GoogleTasksSettingTab(this.app, this));
    if (this.settings.enabledForDailyNotes) {
      this.registerEvent(
        this.app.workspace.on("file-open", (file) => {
          if (file && this.isDailyNote(file)) {
            const today = window.moment().format("YYYY-MM-DD");
            if (!file.name.includes(today)) {
              this.stopAutoRefresh();
              this.currentFile = null;
              return;
            }
            this.currentFile = file;
            this.insertTasks();
            if (this.settings.autoRefresh) {
              this.startAutoRefresh();
            }
          } else {
            this.stopAutoRefresh();
            this.currentFile = null;
          }
        })
      );
      this.registerEvent(
        this.app.vault.on("modify", async (file) => {
          if (this.isSyncing)
            return;
          if (file instanceof import_obsidian.TFile && this.isDailyNote(file)) {
            const today = window.moment().format("YYYY-MM-DD");
            if (!file.name.includes(today))
              return;
            await this.handleFileModify(file);
          }
        })
      );
    }
  }
  onunload() {
    this.stopAutoRefresh();
  }
  startAutoRefresh() {
    this.stopAutoRefresh();
    this.refreshIntervalId = window.setInterval(() => {
      if (this.currentFile && this.isDailyNote(this.currentFile)) {
        const today = window.moment().format("YYYY-MM-DD");
        if (this.currentFile.name.includes(today)) {
          this.insertTasks();
        } else {
          this.stopAutoRefresh();
        }
      }
    }, this.settings.refreshInterval * 1e3);
  }
  stopAutoRefresh() {
    if (this.refreshIntervalId !== null) {
      window.clearInterval(this.refreshIntervalId);
      this.refreshIntervalId = null;
    }
  }
  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }
  isDailyNote(file) {
    if (this.settings.dailyNoteFolder && this.settings.dailyNoteFolder.trim() !== "") {
      const folder = this.settings.dailyNoteFolder.replace(/\/$/, "");
      if (!file.path.startsWith(folder)) {
        return false;
      }
    }
    if (file.path.includes("Templates") || file.path.includes("templates")) {
      return false;
    }
    const dailyNotePattern = /デイリーノート|daily|journal|\d{4}-\d{2}-\d{2}/i;
    return dailyNotePattern.test(file.path);
  }
  // タスクを取得して挿入
  async insertTasks() {
    if (this.isSyncing)
      return;
    console.log("=== insertTasks \u958B\u59CB ===");
    if (!this.settings.googleAccessToken) {
      console.log("\u30A8\u30E9\u30FC: Google\u8A8D\u8A3C\u304C\u5FC5\u8981\u3067\u3059");
      return;
    }
    try {
      const activeFile = this.app.workspace.getActiveFile();
      if (!activeFile)
        return;
      const tasks = await this.fetchTasks();
      console.log("\u53D6\u5F97\u3057\u305F\u30BF\u30B9\u30AF\u6570:", tasks.length);
      const formattedTasks = this.formatTasks(tasks);
      this.isSyncing = true;
      await this.insertToActiveFile(formattedTasks);
      this.isSyncing = false;
      await this.cleanupTasks(activeFile);
    } catch (error) {
      console.error("\u30BF\u30B9\u30AF\u306E\u53D6\u5F97\u306B\u5931\u6557:", error);
      new import_obsidian.Notice("\u30BF\u30B9\u30AF\u306E\u53D6\u5F97\u306B\u5931\u6557\u3057\u307E\u3057\u305F");
      this.isSyncing = false;
    }
  }
  // ★お掃除メソッド（必要な時だけ呼ばれる）
  async cleanupTasks(file) {
    try {
      const content = await this.app.vault.read(file);
      const endMarker = "%%tasks-end%%";
      const endIdx = content.indexOf(endMarker);
      if (endIdx === -1)
        return;
      const absoluteEndIdx = endIdx + endMarker.length;
      const before = content.slice(0, absoluteEndIdx);
      let after = content.slice(absoluteEndIdx);
      const nextHeadingMatchRelative = after.match(/^#+\s+/m);
      let afterContentEndIndex = after.length;
      if (nextHeadingMatchRelative && nextHeadingMatchRelative.index !== void 0) {
        afterContentEndIndex = nextHeadingMatchRelative.index;
      }
      const afterTaskSection = after.slice(0, afterContentEndIndex);
      const restOfFile = after.slice(afterContentEndIndex);
      const cleanedAfterSection = afterTaskSection.split("\n").filter((line) => {
        if (/<!--\s*id:.*?-->/.test(line)) {
          console.log("\u91CD\u8907\u30BF\u30B9\u30AF\u3092\u524A\u9664:", line);
          return false;
        }
        return true;
      }).join("\n");
      if (cleanedAfterSection !== afterTaskSection) {
        const newContent = before + cleanedAfterSection + restOfFile;
        this.isSyncing = true;
        await this.app.vault.modify(file, newContent);
        this.isSyncing = false;
        console.log("\u2705 \u30B4\u30DF\u6383\u9664\u5B8C\u4E86");
      }
    } catch (e) {
      console.error("cleanupTasks error:", e);
      this.isSyncing = false;
    }
  }
  // ファイル変更時の処理（新規タスク検出＆完了状態同期）
  async handleFileModify(file) {
    try {
      const content = await this.app.vault.read(file);
      const headingText = this.settings.tasksHeading;
      const escapedHeading = headingText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const headingRegex = new RegExp(`^${escapedHeading}\\s*$`, "m");
      const match = content.match(headingRegex);
      if (!match)
        return;
      const headingEnd = match.index + match[0].length;
      const afterHeading = content.slice(headingEnd);
      const nextHeadingMatch = afterHeading.match(/^#+\s+/m);
      const searchEnd = (nextHeadingMatch == null ? void 0 : nextHeadingMatch.index) !== void 0 ? headingEnd + nextHeadingMatch.index : content.length;
      const section = content.slice(headingEnd, searchEnd);
      const lines = section.split("\n");
      let hasChanges = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const taskMatch = line.match(/^(\s*)-\s*\[([ x])\]\s+(.*)$/);
        if (taskMatch) {
          const indent = taskMatch[1];
          const status = taskMatch[2];
          const text = taskMatch[3];
          const idMatch = text.match(/<!--\s*id:(.*?)\s*-->/);
          if (!idMatch) {
            let cleanText = text.replace(/^\s*\d{1,2}:\d{2}\s+/, "").trim();
            console.log(`\u65B0\u898F\u30BF\u30B9\u30AF\u691C\u51FA: ${cleanText}`);
            this.isSyncing = true;
            try {
              const newTask = await this.createGoogleTask(cleanText);
              if (newTask) {
                const newLine = `${indent}- [${status}] ${cleanText} <!-- id:${newTask.id} -->`;
                lines[i] = newLine;
                hasChanges = true;
                new import_obsidian.Notice(`Google Tasks\u306B\u8FFD\u52A0\u3057\u307E\u3057\u305F: ${cleanText}`);
              }
            } catch (e) {
              console.error("\u30BF\u30B9\u30AF\u8FFD\u52A0\u5931\u6557", e);
              new import_obsidian.Notice("\u30BF\u30B9\u30AF\u306E\u8FFD\u52A0\u306B\u5931\u6557\u3057\u307E\u3057\u305F");
            } finally {
              this.isSyncing = false;
            }
          } else {
            const taskId = idMatch[1].trim();
            if (status === "x") {
              console.log(`\u30BF\u30B9\u30AF\u5B8C\u4E86\u3092\u691C\u77E5: ${taskId}`);
              this.isSyncing = true;
              try {
                await this.updateGoogleTaskStatus(taskId, "completed");
                const taskText = text.replace(/<!--\s*id:.*?-->/g, "").trim();
                await this.addCompletedTaskToThino(file, taskText);
              } catch (e) {
                console.error("\u30BF\u30B9\u30AF\u5B8C\u4E86\u5931\u6557", e);
              } finally {
                this.isSyncing = false;
              }
            } else if (status === " ") {
              console.log(`\u30BF\u30B9\u30AF\u672A\u5B8C\u4E86\u3092\u691C\u77E5: ${taskId}`);
              this.isSyncing = true;
              try {
                await this.updateGoogleTaskStatus(taskId, "needsAction");
              } catch (e) {
                console.error("\u30BF\u30B9\u30AF\u672A\u5B8C\u4E86\u5931\u6557", e);
              } finally {
                this.isSyncing = false;
              }
            }
          }
        }
      }
      if (hasChanges) {
        const newSection = lines.join("\n");
        const newContent = content.slice(0, headingEnd) + newSection + content.slice(searchEnd);
        this.isSyncing = true;
        await this.app.vault.modify(file, newContent);
        this.isSyncing = false;
        console.log("\u65B0\u898F\u30BF\u30B9\u30AF\u8FFD\u52A0\u5B8C\u4E86\u3002\u540C\u671F\u5F85\u6A5F\u4E2D(500ms)...");
        await new Promise((resolve) => setTimeout(resolve, 500));
        this.insertTasks();
      }
    } catch (error) {
      console.error("handleFileModify\u30A8\u30E9\u30FC:", error);
      this.isSyncing = false;
    }
  }
  // ★完了タスクをThinoセクションに追加
  async addCompletedTaskToThino(file, taskText) {
    try {
      const content = await this.app.vault.read(file);
      const timeMatch = taskText.match(/^\s*(\d{1,2}:\d{2})\s+/);
      let timestamp;
      let cleanTaskText;
      if (timeMatch) {
        timestamp = timeMatch[1];
        cleanTaskText = taskText.replace(/^\s*\d{1,2}:\d{2}\s+/, "").trim();
      } else {
        const now = new Date();
        timestamp = `${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`;
        cleanTaskText = taskText;
      }
      const thinoHeading = "### Thino";
      const thinoMatch = content.match(new RegExp(`^${thinoHeading}\\s*$`, "m"));
      if (!thinoMatch || thinoMatch.index === void 0) {
        console.log("### Thino \u30BB\u30AF\u30B7\u30E7\u30F3\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093");
        return;
      }
      const thinoEnd = thinoMatch.index + thinoMatch[0].length;
      const afterThino = content.slice(thinoEnd);
      const boundaryRegex = /(\n\s*\n)|(\n\s*---|===)|(\n#+\s+)/;
      const boundaryMatch = afterThino.match(boundaryRegex);
      let insertIndexRelative = afterThino.length;
      if (boundaryMatch && boundaryMatch.index !== void 0) {
        insertIndexRelative = boundaryMatch.index;
      }
      const insertPos = thinoEnd + insertIndexRelative;
      const beforeThino = content.slice(0, insertPos);
      const afterThinoContent = content.slice(insertPos);
      const completedTask = `
- ${timestamp} #done ${cleanTaskText}`;
      const newContent = beforeThino + completedTask + afterThinoContent;
      this.isSyncing = true;
      await this.app.vault.modify(file, newContent);
      this.isSyncing = false;
      console.log(`\u5B8C\u4E86\u30BF\u30B9\u30AF\u3092Thino\u306B\u8FFD\u52A0: ${completedTask.trim()}`);
    } catch (e) {
      console.error("addCompletedTaskToThino error:", e);
      this.isSyncing = false;
    }
  }
  // Google Tasks作成API
  async createGoogleTask(title) {
    const listId = this.settings.taskListId || "@default";
    const url = `https://tasks.googleapis.com/tasks/v1/lists/${listId}/tasks`;
    const body = {
      title
    };
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${this.settings.googleAccessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      if (response.status === 401) {
        await this.refreshAccessToken();
        return this.createGoogleTask(title);
      }
      throw new Error(`Create Task API error: ${response.status}`);
    }
    return await response.json();
  }
  // ★新規追加: Google Tasksのステータス更新API
  async updateGoogleTaskStatus(taskId, status) {
    const listId = this.settings.taskListId || "@default";
    const url = `https://tasks.googleapis.com/tasks/v1/lists/${listId}/tasks/${taskId}`;
    const body = {
      id: taskId,
      status
    };
    const response = await fetch(url, {
      method: "PATCH",
      headers: {
        "Authorization": `Bearer ${this.settings.googleAccessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      if (response.status === 401) {
        await this.refreshAccessToken();
        return this.updateGoogleTaskStatus(taskId, status);
      }
      throw new Error(`Update Task API error: ${response.status}`);
    }
  }
  // Google Tasks API からタスクを取得
  async fetchTasks() {
    const listId = this.settings.taskListId || "@default";
    const url = `https://tasks.googleapis.com/tasks/v1/lists/${listId}/tasks?showCompleted=false&showHidden=false`;
    const response = await fetch(url, {
      headers: {
        "Authorization": `Bearer ${this.settings.googleAccessToken}`
      }
    });
    if (!response.ok) {
      if (response.status === 401) {
        await this.refreshAccessToken();
        return this.fetchTasks();
      }
      throw new Error(`API error: ${response.status}`);
    }
    const data = await response.json();
    return data.items || [];
  }
  // タスクリストの一覧を取得
  async fetchTaskLists() {
    const url = "https://tasks.googleapis.com/tasks/v1/users/@me/lists";
    const response = await fetch(url, {
      headers: {
        "Authorization": `Bearer ${this.settings.googleAccessToken}`
      }
    });
    if (!response.ok) {
      if (response.status === 401) {
        await this.refreshAccessToken();
        return this.fetchTaskLists();
      }
      throw new Error(`API error: ${response.status}`);
    }
    const data = await response.json();
    return data.items || [];
  }
  // タスクをMarkdownリスト形式にフォーマット
  formatTasks(tasks) {
    if (tasks.length === 0) {
      return "\u30BF\u30B9\u30AF\u306F\u3042\u308A\u307E\u305B\u3093";
    }
    let formatted = "";
    for (const task of tasks) {
      const checkbox = task.status === "completed" ? "[x]" : "[ ]";
      formatted += `- ${checkbox} ${task.title} <!-- id:${task.id} -->
`;
      if (task.notes) {
        const notes = task.notes.split("\n").map((line) => `    ${line}`).join("\n");
        formatted += `${notes}
`;
      }
      if (task.due) {
        const date = new Date(task.due);
        formatted += `	- \u{1F4C5} \u671F\u9650: ${date.toLocaleDateString()}
`;
      }
    }
    return formatted;
  }
  // アクティブファイルに挿入
  async insertToActiveFile(content) {
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile)
      return;
    const currentContent = await this.app.vault.read(activeFile);
    const headingText = this.settings.tasksHeading;
    const escapedHeading = headingText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const headingRegex = new RegExp(`^${escapedHeading}\\s*$`, "m");
    const startMarker = "%%tasks-start%%";
    const endMarker = "%%tasks-end%%";
    let headingMatch = currentContent.match(headingRegex);
    if (!headingMatch || headingMatch.index === void 0) {
      console.log(`\u898B\u51FA\u3057 ${headingText} \u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093\u3002\u672B\u5C3E\u306B\u8FFD\u52A0\u3057\u307E\u3059\u3002`);
      const newSection = `

${headingText}
${startMarker}
${content}
${endMarker}`;
      await this.app.vault.modify(activeFile, currentContent + newSection);
      new import_obsidian.Notice(`\u30BF\u30B9\u30AF\u3092\u672B\u5C3E\u306B\u8FFD\u52A0\u3057\u307E\u3057\u305F: ${headingText}`);
      return;
    }
    const headingEnd = headingMatch.index + headingMatch[0].length;
    const sectionStartIdx = currentContent.indexOf(startMarker, headingEnd);
    const sectionEndIdx = currentContent.indexOf(endMarker, headingEnd);
    if (sectionStartIdx === -1 || sectionEndIdx === -1 || sectionEndIdx < sectionStartIdx) {
      const before2 = currentContent.slice(0, headingEnd);
      const after2 = currentContent.slice(headingEnd);
      const newParams = `
${startMarker}
${content}
${endMarker}`;
      const newContent2 = `${before2}${newParams}${after2}`;
      await this.app.vault.modify(activeFile, newContent2);
      return;
    }
    const absoluteStartIdx = sectionStartIdx + startMarker.length;
    const absoluteEndIdx = sectionEndIdx;
    const before = currentContent.slice(0, absoluteStartIdx);
    let after = currentContent.slice(absoluteEndIdx);
    const trimmed = content.trim();
    const newContent = `${before}
${trimmed}
${after}`;
    if (newContent !== currentContent) {
      await this.app.vault.modify(activeFile, newContent);
    }
  }
  // Google OAuth認証
  async authenticate() {
    if (!this.settings.googleClientId || !this.settings.googleClientSecret) {
      new import_obsidian.Notice("\u5148\u306B\u30AF\u30E9\u30A4\u30A2\u30F3\u30C8ID\u3068\u30B7\u30FC\u30AF\u30EC\u30C3\u30C8\u3092\u8A2D\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044");
      return;
    }
    const PORT = 8080;
    const REDIRECT_URI = `http://localhost:${PORT}/callback`;
    const SCOPE = "https://www.googleapis.com/auth/tasks";
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(this.settings.googleClientId)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&scope=${encodeURIComponent(SCOPE)}&access_type=offline&prompt=consent`;
    try {
      const http = window.require("http");
      const server = http.createServer(async (req, res) => {
        var _a;
        if ((_a = req.url) == null ? void 0 : _a.startsWith("/callback")) {
          const url = new URL(req.url, `http://localhost:${PORT}`);
          const code = url.searchParams.get("code");
          if (code) {
            try {
              await this.exchangeCodeForToken(code, REDIRECT_URI);
              res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
              res.end("<h1>\u2705 \u8A8D\u8A3C\u6210\u529F!</h1><p>\u3053\u306E\u30BF\u30D6\u3092\u9589\u3058\u3066Obsidian\u306B\u623B\u3063\u3066\u304F\u3060\u3055\u3044\u3002</p><script>setTimeout(() => window.close(), 2000);<\/script>");
              new import_obsidian.Notice("\u8A8D\u8A3C\u306B\u6210\u529F\u3057\u307E\u3057\u305F!");
            } catch (error) {
              res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
              res.end("<h1>\u274C \u8A8D\u8A3C\u5931\u6557</h1><p>\u30A8\u30E9\u30FC\u304C\u767A\u751F\u3057\u307E\u3057\u305F\u3002</p>");
              new import_obsidian.Notice("\u8A8D\u8A3C\u306B\u5931\u6557\u3057\u307E\u3057\u305F");
            }
            setTimeout(() => server.close(), 3e3);
          }
        }
      });
      server.listen(PORT, () => {
        window.open(authUrl, "_blank");
        new import_obsidian.Notice("\u30D6\u30E9\u30A6\u30B6\u3067\u8A8D\u8A3C\u3092\u5B8C\u4E86\u3057\u3066\u304F\u3060\u3055\u3044");
      });
      setTimeout(() => {
        server.close();
      }, 6e4);
    } catch (error) {
      console.error("http\u30E2\u30B8\u30E5\u30FC\u30EB\u304C\u4F7F\u3048\u307E\u305B\u3093:", error);
      new import_obsidian.Notice("http\u30E2\u30B8\u30E5\u30FC\u30EB\u30A8\u30E9\u30FC: \u624B\u52D5\u8A8D\u8A3C\u306F\u672A\u5B9F\u88C5");
    }
  }
  async exchangeCodeForToken(code, redirectUri) {
    const url = "https://oauth2.googleapis.com/token";
    const body = new URLSearchParams({
      code,
      client_id: this.settings.googleClientId,
      client_secret: this.settings.googleClientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code"
    });
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString()
    });
    if (!response.ok)
      throw new Error("\u30C8\u30FC\u30AF\u30F3\u53D6\u5F97\u5931\u6557");
    const data = await response.json();
    this.settings.googleAccessToken = data.access_token;
    this.settings.googleRefreshToken = data.refresh_token;
    await this.saveSettings();
  }
  async refreshAccessToken() {
    const url = "https://oauth2.googleapis.com/token";
    const body = new URLSearchParams({
      client_id: this.settings.googleClientId,
      client_secret: this.settings.googleClientSecret,
      refresh_token: this.settings.googleRefreshToken,
      grant_type: "refresh_token"
    });
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString()
    });
    if (!response.ok)
      throw new Error("\u30C8\u30FC\u30AF\u30F3\u30EA\u30D5\u30EC\u30C3\u30B7\u30E5\u5931\u6557");
    const data = await response.json();
    this.settings.googleAccessToken = data.access_token;
    await this.saveSettings();
  }
};
var GoogleTasksSettingTab = class extends import_obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Google Tasks Sync" });
    new import_obsidian.Setting(containerEl).setName("Google Client ID").addText((text) => text.setValue(this.plugin.settings.googleClientId).onChange(async (value) => {
      this.plugin.settings.googleClientId = value;
      await this.plugin.saveSettings();
    }));
    new import_obsidian.Setting(containerEl).setName("Google Client Secret").addText((text) => text.setValue(this.plugin.settings.googleClientSecret).onChange(async (value) => {
      this.plugin.settings.googleClientSecret = value;
      await this.plugin.saveSettings();
    }));
    const isAuthorized = !!this.plugin.settings.googleAccessToken;
    new import_obsidian.Setting(containerEl).setName("Google\u8A8D\u8A3C").setDesc(isAuthorized ? "\u2705 \u8A8D\u8A3C\u6E08\u307F" : "\u274C \u672A\u8A8D\u8A3C").addButton((button) => button.setButtonText(isAuthorized ? "\u518D\u8A8D\u8A3C" : "\u8A8D\u8A3C\u3059\u308B").setCta().onClick(() => {
      this.plugin.authenticate();
    }));
    new import_obsidian.Setting(containerEl).setName("\u30C7\u30A4\u30EA\u30FC\u30CE\u30FC\u30C8\u30D5\u30A9\u30EB\u30C0").setDesc("\u3053\u306E\u30D5\u30A9\u30EB\u30C0\u4EE5\u4E0B\u306E\u30D5\u30A1\u30A4\u30EB\u306E\u307F\u3092\u540C\u671F\u5BFE\u8C61\u3068\u3057\u307E\u3059\uFF08\u4F8B: 01-Daily notes\uFF09\u3002").addText((text) => text.setPlaceholder("Example: 01-Daily notes").setValue(this.plugin.settings.dailyNoteFolder).onChange(async (value) => {
      this.plugin.settings.dailyNoteFolder = value;
      await this.plugin.saveSettings();
    }));
    new import_obsidian.Setting(containerEl).setName("\u30BF\u30B9\u30AF\u30EA\u30B9\u30C8ID").setDesc("\u540C\u671F\u3059\u308B\u30BF\u30B9\u30AF\u30EA\u30B9\u30C8\u306EID\u3002\u4E0B\u306E\u30DC\u30BF\u30F3\u3067\u4E00\u89A7\u3092\u78BA\u8A8D\u3057\u3001ID\u3092\u30B3\u30D4\u30FC\u3057\u3066\u8CBC\u308A\u4ED8\u3051\u3066\u304F\u3060\u3055\u3044\u3002").addText((text) => text.setPlaceholder("@default").setValue(this.plugin.settings.taskListId).onChange(async (value) => {
      this.plugin.settings.taskListId = value;
      await this.plugin.saveSettings();
    }));
    const listContainer = containerEl.createDiv();
    new import_obsidian.Setting(containerEl).setName("\u30BF\u30B9\u30AF\u30EA\u30B9\u30C8\u4E00\u89A7\u3092\u78BA\u8A8D").setDesc("\u30A2\u30AB\u30A6\u30F3\u30C8\u306B\u3042\u308B\u30BF\u30B9\u30AF\u30EA\u30B9\u30C8\u306E\u4E00\u89A7\u3068ID\u3092\u8868\u793A\u3057\u307E\u3059").addButton((button) => button.setButtonText("\u30EA\u30B9\u30C8\u53D6\u5F97").onClick(async () => {
      listContainer.empty();
      listContainer.createEl("p", { text: "\u53D6\u5F97\u4E2D..." });
      try {
        const lists = await this.plugin.fetchTaskLists();
        listContainer.empty();
        if (lists.length === 0) {
          listContainer.createEl("p", { text: "\u30BF\u30B9\u30AF\u30EA\u30B9\u30C8\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093\u3067\u3057\u305F\u3002" });
          return;
        }
        const table = listContainer.createEl("table", {
          cls: "google-tasks-list-table",
          attr: { style: "width: 100%; border-collapse: collapse; margin-top: 10px;" }
        });
        const header = table.createEl("tr");
        header.createEl("th", { text: "\u30EA\u30B9\u30C8\u540D (Title)", attr: { style: "text-align: left; border-bottom: 1px solid var(--background-modifier-border); padding: 5px;" } });
        header.createEl("th", { text: "ID", attr: { style: "text-align: left; border-bottom: 1px solid var(--background-modifier-border); padding: 5px;" } });
        lists.forEach((list) => {
          const row = table.createEl("tr");
          row.createEl("td", { text: list.title, attr: { style: "padding: 5px; border-bottom: 1px solid var(--background-modifier-border);" } });
          const idCell = row.createEl("td", { attr: { style: "padding: 5px; border-bottom: 1px solid var(--background-modifier-border); font-family: monospace;" } });
          idCell.createEl("span", { text: list.id });
          const copyBtn = idCell.createEl("button", { text: "Copy", attr: { style: "margin-left: 10px; font-size: 0.8em; padding: 2px 8px;" } });
          copyBtn.onclick = () => {
            navigator.clipboard.writeText(list.id);
            new import_obsidian.Notice(`ID\u3092\u30B3\u30D4\u30FC\u3057\u307E\u3057\u305F: ${list.title}`);
            this.plugin.settings.taskListId = list.id;
            this.plugin.saveSettings();
          };
        });
      } catch (error) {
        listContainer.empty();
        listContainer.createEl("p", { text: `\u30A8\u30E9\u30FC: ${error.message}`, attr: { style: "color: var(--text-error);" } });
      }
    }));
    new import_obsidian.Setting(containerEl).setName("\u633F\u5165\u5148\u306E\u898B\u51FA\u3057").setDesc("\u30BF\u30B9\u30AF\u3092\u633F\u5165\u3059\u308B\u30BB\u30AF\u30B7\u30E7\u30F3\u306E\u898B\u51FA\u3057 (\u4F8B: ### Task)").addText((text) => text.setPlaceholder("### Task").setValue(this.plugin.settings.tasksHeading).onChange(async (value) => {
      this.plugin.settings.tasksHeading = value;
      await this.plugin.saveSettings();
    }));
    containerEl.createEl("h3", { text: "\u30C6\u30F3\u30D7\u30EC\u30FC\u30C8\u8A2D\u5B9A\u30B5\u30DD\u30FC\u30C8" });
    const templateDiv = containerEl.createDiv({ cls: "google-tasks-sync-template-helper" });
    templateDiv.createEl("h4", { text: "\u30BF\u30B9\u30AF\u633F\u5165\u7528\u30B3\u30FC\u30C9" });
    templateDiv.createEl("p", {
      text: "\u30C7\u30A4\u30EA\u30FC\u30CE\u30FC\u30C8\u5185\u3067\u30BF\u30B9\u30AF\u3092\u8868\u793A\u3057\u305F\u3044\u5834\u6240\u306B\u8CBC\u308A\u4ED8\u3051\u3066\u304F\u3060\u3055\u3044\u3002\uFF08\u203B\u8CBC\u308A\u4ED8\u3051\u306A\u304F\u3066\u3082\u3001\u898B\u51FA\u3057\u3055\u3048\u3042\u308C\u3070\u81EA\u52D5\u3067\u8FFD\u52A0\u3055\u308C\u307E\u3059\uFF09",
      attr: { style: "font-size: 0.9em; opacity: 0.8; margin-bottom: 8px;" }
    });
    const copyBodyBtn = templateDiv.createEl("button", { text: "\u30B3\u30FC\u30C9\u3092\u30B3\u30D4\u30FC" });
    copyBodyBtn.onclick = () => {
      const heading = this.plugin.settings.tasksHeading || "### Task";
      const content = `${heading}
<%* await app.commands.executeCommandById('obsidian-google-tasks-sync:insert-google-tasks'); '' %>
%%tasks-start%%
%%tasks-end%%`;
      navigator.clipboard.writeText(content).then(() => {
        new import_obsidian.Notice("\u30AF\u30EA\u30C3\u30D7\u30DC\u30FC\u30C9\u306B\u30B3\u30D4\u30FC\u3057\u307E\u3057\u305F\uFF01");
      });
    };
  }
};
