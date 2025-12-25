import { App, Plugin, PluginSettingTab, Setting, Notice, TFile, TAbstractFile } from 'obsidian';

interface GoogleTasksSettings {
    googleClientId: string;
    googleClientSecret: string;
    googleAccessToken: string;
    googleRefreshToken: string;
    enabledForDailyNotes: boolean;
    autoRefresh: boolean;
    refreshInterval: number; // 秒単位
    taskListId: string; // 対象のタスクリストID (@default など)
    tasksHeading: string; // 挿入先の見出し
    dailyNoteFolder: string; // 監視対象のフォルダ
}

const DEFAULT_SETTINGS: GoogleTasksSettings = {
    googleClientId: '',
    googleClientSecret: '',
    googleAccessToken: '',
    googleRefreshToken: '',
    enabledForDailyNotes: true,
    autoRefresh: true,
    refreshInterval: 60,
    taskListId: '@default',
    tasksHeading: '### Task',
    dailyNoteFolder: '',
};

// Google Taskの型定義
interface GoogleTask {
    id: string;
    title: string;
    updated: string;
    selfLink: string;
    parent?: string;
    position: string;
    notes?: string;
    status: 'needsAction' | 'completed';
    due?: string;
    completed?: string;
    deleted?: boolean;
    hidden?: boolean;
}

export default class GoogleTasksSyncPlugin extends Plugin {
    settings: GoogleTasksSettings;
    authCallbackUrl: string = '';
    private refreshIntervalId: number | null = null;
    private currentFile: TFile | null = null;
    private isSyncing: boolean = false; // 無限ループ防止用フラグ

    async onload() {
        await this.loadSettings();

        // コマンド: 今日のタスクを挿入
        this.addCommand({
            id: 'insert-google-tasks',
            name: 'Google Tasksを挿入',
            callback: () => {
                this.insertTasks();
            }
        });

        // コマンド: Google認証
        this.addCommand({
            id: 'authenticate-google-tasks',
            name: 'Googleアカウントで認証 (Tasks)',
            callback: () => {
                this.authenticate();
            }
        });

        // 設定タブを追加
        this.addSettingTab(new GoogleTasksSettingTab(this.app, this));

        // デイリーノート自動挿入 (file-open)
        if (this.settings.enabledForDailyNotes) {
            this.registerEvent(
                this.app.workspace.on('file-open', (file) => {
                    if (file && this.isDailyNote(file)) {
                        // 今日ではない場合、自動更新は停止
                        const today = (window as any).moment().format('YYYY-MM-DD');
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

            // ファイル変更の監視 (modify) - 新規タスク検知用
            this.registerEvent(
                this.app.vault.on('modify', async (file) => {
                    if (this.isSyncing) return; // 自分が書き込んだ変更は無視
                    if (file instanceof TFile && this.isDailyNote(file)) {
                        // 今日ではない場合は無視（誤操作防止）
                        const today = (window as any).moment().format('YYYY-MM-DD');
                        if (!file.name.includes(today)) return;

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
                const today = (window as any).moment().format('YYYY-MM-DD');
                if (this.currentFile.name.includes(today)) {
                    this.insertTasks();
                } else {
                    this.stopAutoRefresh();
                }
            }
        }, this.settings.refreshInterval * 1000);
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

    isDailyNote(file: TFile): boolean {
        if (this.settings.dailyNoteFolder && this.settings.dailyNoteFolder.trim() !== '') {
            const folder = this.settings.dailyNoteFolder.replace(/\/$/, '');
            if (!file.path.startsWith(folder)) {
                return false;
            }
        }
        if (file.path.includes('Templates') || file.path.includes('templates')) {
            return false;
        }
        const dailyNotePattern = /デイリーノート|daily|journal|\d{4}-\d{2}-\d{2}/i;
        return dailyNotePattern.test(file.path);
    }

    // タスクを取得して挿入
    async insertTasks() {
        if (this.isSyncing) return;
        console.log('=== insertTasks 開始 ===');
        if (!this.settings.googleAccessToken) {
            console.log('エラー: Google認証が必要です');
            return;
        }

        try {
            const activeFile = this.app.workspace.getActiveFile();
            if (!activeFile) return;

            const tasks = await this.fetchTasks();
            console.log('取得したタスク数:', tasks.length);

            const formattedTasks = this.formatTasks(tasks);
            // ファイル変更イベントをトリガーしないようにフラグを立てる
            this.isSyncing = true;
            await this.insertToActiveFile(formattedTasks);
            this.isSyncing = false;

            // 同期後にお掃除を1回だけ実行
            await this.cleanupTasks(activeFile);

        } catch (error) {
            console.error('タスクの取得に失敗:', error);
            new Notice('タスクの取得に失敗しました');
            this.isSyncing = false;
        }
    }

    // ★お掃除メソッド（必要な時だけ呼ばれる）
    async cleanupTasks(file: TFile) {
        try {
            const content = await this.app.vault.read(file);
            const endMarker = '%%tasks-end%%';
            const endIdx = content.indexOf(endMarker);

            if (endIdx === -1) return;

            const absoluteEndIdx = endIdx + endMarker.length;
            const before = content.slice(0, absoluteEndIdx);
            let after = content.slice(absoluteEndIdx);

            // 次の見出しまでを対象とする
            const nextHeadingMatchRelative = after.match(/^#+\s+/m);
            let afterContentEndIndex = after.length;
            if (nextHeadingMatchRelative && nextHeadingMatchRelative.index !== undefined) {
                afterContentEndIndex = nextHeadingMatchRelative.index;
            }

            const afterTaskSection = after.slice(0, afterContentEndIndex);
            const restOfFile = after.slice(afterContentEndIndex);

            // 行ごとにフィルター (ID付きタスクのみ削除、それ以外は全て残す)
            const cleanedAfterSection = afterTaskSection.split('\n').filter(line => {
                // ID付きタスク (<!-- id:xxx -->) のみ削除
                if (/<!--\s*id:.*?-->/.test(line)) {
                    console.log('重複タスクを削除:', line);
                    return false;
                }
                // それ以外（空行、メモ、マーカーなど）は全て残す
                return true;
            }).join('\n');

            if (cleanedAfterSection !== afterTaskSection) {
                const newContent = before + cleanedAfterSection + restOfFile;
                this.isSyncing = true;
                await this.app.vault.modify(file, newContent);
                this.isSyncing = false;
                console.log('✅ ゴミ掃除完了');
            }

        } catch (e) {
            console.error('cleanupTasks error:', e);
            this.isSyncing = false;
        }
    }

    // ファイル変更時の処理（新規タスク検出＆完了状態同期）
    async handleFileModify(file: TFile) {
        try {
            const content = await this.app.vault.read(file);

            // タスクセクション抽出
            const headingText = this.settings.tasksHeading;
            const escapedHeading = headingText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const headingRegex = new RegExp(`^${escapedHeading}\\s*$`, 'm');
            const match = content.match(headingRegex);

            if (!match) return;

            const headingEnd = match.index! + match[0].length;
            const afterHeading = content.slice(headingEnd);
            const nextHeadingMatch = afterHeading.match(/^#+\s+/m);
            const searchEnd = nextHeadingMatch?.index !== undefined
                ? headingEnd + nextHeadingMatch.index
                : content.length;

            const section = content.slice(headingEnd, searchEnd);

            // 行ごとに解析
            const lines = section.split('\n');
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
                        // 新規タスク（IDなし）の処理
                        let cleanText = text.replace(/^\s*\d{1,2}:\d{2}\s+/, '').trim();

                        console.log(`新規タスク検出: ${cleanText}`);

                        this.isSyncing = true;
                        try {
                            const newTask = await this.createGoogleTask(cleanText);
                            if (newTask) {
                                const newLine = `${indent}- [${status}] ${cleanText} <!-- id:${newTask.id} -->`;
                                lines[i] = newLine;
                                hasChanges = true;
                                new Notice(`Google Tasksに追加しました: ${cleanText}`);
                            }
                        } catch (e) {
                            console.error('タスク追加失敗', e);
                            new Notice('タスクの追加に失敗しました');
                        } finally {
                            this.isSyncing = false;
                        }
                    } else {
                        // 既存タスク（IDあり）のチェック状態変更を検知
                        const taskId = idMatch[1].trim();

                        if (status === 'x') {
                            // チェックが入った → Google Tasksで完了にする
                            console.log(`タスク完了を検知: ${taskId}`);
                            this.isSyncing = true;
                            try {
                                await this.updateGoogleTaskStatus(taskId, 'completed');

                                // ★完了タスクをThinoセクションに移動
                                const taskText = text.replace(/<!--\s*id:.*?-->/g, '').trim();
                                await this.addCompletedTaskToThino(file, taskText);

                                // new Notice('Google Tasksで完了にしました');
                            } catch (e) {
                                console.error('タスク完了失敗', e);
                            } finally {
                                this.isSyncing = false;
                            }
                        } else if (status === ' ') {
                            // チェックが外れた → Google Tasksで未完了に戻す
                            console.log(`タスク未完了を検知: ${taskId}`);
                            this.isSyncing = true;
                            try {
                                await this.updateGoogleTaskStatus(taskId, 'needsAction');
                                // new Notice('Google Tasksで未完了に戻しました');
                            } catch (e) {
                                console.error('タスク未完了失敗', e);
                            } finally {
                                this.isSyncing = false;
                            }
                        }
                    }
                }
            }

            if (hasChanges) {
                const newSection = lines.join('\n');
                const newContent = content.slice(0, headingEnd) + newSection + content.slice(searchEnd);

                this.isSyncing = true;
                await this.app.vault.modify(file, newContent);
                this.isSyncing = false;

                // ID付与後、同期を実行
                console.log('新規タスク追加完了。同期待機中(500ms)...');
                await new Promise(resolve => setTimeout(resolve, 500));
                this.insertTasks();
            }

        } catch (error) {
            console.error('handleFileModifyエラー:', error);
            this.isSyncing = false;
        }
    }

    // ★完了タスクをThinoセクションに追加
    async addCompletedTaskToThino(file: TFile, taskText: string) {
        try {
            const content = await this.app.vault.read(file);

            // 時刻を抽出または現在時刻を取得
            const timeMatch = taskText.match(/^\s*(\d{1,2}:\d{2})\s+/);
            let timestamp: string;
            let cleanTaskText: string;

            if (timeMatch) {
                timestamp = timeMatch[1];
                cleanTaskText = taskText.replace(/^\s*\d{1,2}:\d{2}\s+/, '').trim();
            } else {
                const now = new Date();
                timestamp = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
                cleanTaskText = taskText;
            }

            // ### Thino セクションを探す
            const thinoHeading = '### Thino';
            const thinoMatch = content.match(new RegExp(`^${thinoHeading}\\s*$`, 'm'));

            if (!thinoMatch || thinoMatch.index === undefined) {
                console.log('### Thino セクションが見つかりません');
                return;
            }

            const thinoEnd = thinoMatch.index + thinoMatch[0].length;

            // 挿入位置を探す: 最初の「空行」または「区切り線」または「次の見出し」
            const afterThino = content.slice(thinoEnd);
            const boundaryRegex = /(\n\s*\n)|(\n\s*---|===)|(\n#+\s+)/;
            const boundaryMatch = afterThino.match(boundaryRegex);

            let insertIndexRelative = afterThino.length;

            if (boundaryMatch && boundaryMatch.index !== undefined) {
                insertIndexRelative = boundaryMatch.index;
            }

            const insertPos = thinoEnd + insertIndexRelative;

            const beforeThino = content.slice(0, insertPos);
            const afterThinoContent = content.slice(insertPos);

            // 完了タスクを追加
            const completedTask = `\n- ${timestamp} #done ${cleanTaskText}`;
            const newContent = beforeThino + completedTask + afterThinoContent;

            this.isSyncing = true;
            await this.app.vault.modify(file, newContent);
            this.isSyncing = false;

            console.log(`完了タスクをThinoに追加: ${completedTask.trim()}`);

        } catch (e) {
            console.error('addCompletedTaskToThino error:', e);
            this.isSyncing = false;
        }
    }

    // Google Tasks作成API
    async createGoogleTask(title: string): Promise<GoogleTask | null> {
        const listId = this.settings.taskListId || '@default';
        const url = `https://tasks.googleapis.com/tasks/v1/lists/${listId}/tasks`;

        const body = {
            title: title
        };

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.settings.googleAccessToken}`,
                'Content-Type': 'application/json'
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
    async updateGoogleTaskStatus(taskId: string, status: 'needsAction' | 'completed'): Promise<void> {
        const listId = this.settings.taskListId || '@default';
        const url = `https://tasks.googleapis.com/tasks/v1/lists/${listId}/tasks/${taskId}`;

        const body = {
            id: taskId,
            status: status
        };

        const response = await fetch(url, {
            method: 'PATCH',
            headers: {
                'Authorization': `Bearer ${this.settings.googleAccessToken}`,
                'Content-Type': 'application/json'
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
    async fetchTasks(): Promise<GoogleTask[]> {
        const listId = this.settings.taskListId || '@default';
        const url = `https://tasks.googleapis.com/tasks/v1/lists/${listId}/tasks?showCompleted=false&showHidden=false`;

        const response = await fetch(url, {
            headers: {
                'Authorization': `Bearer ${this.settings.googleAccessToken}`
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
    async fetchTaskLists(): Promise<any[]> {
        const url = 'https://tasks.googleapis.com/tasks/v1/users/@me/lists';

        const response = await fetch(url, {
            headers: {
                'Authorization': `Bearer ${this.settings.googleAccessToken}`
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
    formatTasks(tasks: GoogleTask[]): string {
        if (tasks.length === 0) {
            return 'タスクはありません';
        }

        let formatted = '';
        for (const task of tasks) {
            const checkbox = task.status === 'completed' ? '[x]' : '[ ]';

            formatted += `- ${checkbox} ${task.title} <!-- id:${task.id} -->\n`;
            if (task.notes) {
                const notes = task.notes.split('\n').map(line => `    ${line}`).join('\n');
                formatted += `${notes}\n`;
            }
            if (task.due) {
                const date = new Date(task.due);
                formatted += `\t- 📅 期限: ${date.toLocaleDateString()}\n`;
            }
        }
        return formatted;
    }

    // アクティブファイルに挿入
    async insertToActiveFile(content: string) {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) return;

        const currentContent = await this.app.vault.read(activeFile);

        const headingText = this.settings.tasksHeading;
        const escapedHeading = headingText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const headingRegex = new RegExp(`^${escapedHeading}\\s*$`, 'm');
        const startMarker = '%%tasks-start%%';
        const endMarker = '%%tasks-end%%';

        let headingMatch = currentContent.match(headingRegex);

        if (!headingMatch || headingMatch.index === undefined) {
            console.log(`見出し ${headingText} が見つかりません。末尾に追加します。`);
            const newSection = `\n\n${headingText}\n${startMarker}\n${content}\n${endMarker}`;

            await this.app.vault.modify(activeFile, currentContent + newSection);
            new Notice(`タスクを末尾に追加しました: ${headingText}`);
            return;
        }

        const headingEnd = headingMatch.index + headingMatch[0].length;
        const sectionStartIdx = currentContent.indexOf(startMarker, headingEnd);
        const sectionEndIdx = currentContent.indexOf(endMarker, headingEnd);

        if (sectionStartIdx === -1 || sectionEndIdx === -1 || sectionEndIdx < sectionStartIdx) {
            const before = currentContent.slice(0, headingEnd);
            const after = currentContent.slice(headingEnd);

            const newParams = `\n${startMarker}\n${content}\n${endMarker}`;
            const newContent = `${before}${newParams}${after}`;

            await this.app.vault.modify(activeFile, newContent);
            return;
        }

        const absoluteStartIdx = sectionStartIdx + startMarker.length;
        const absoluteEndIdx = sectionEndIdx;

        const before = currentContent.slice(0, absoluteStartIdx);
        let after = currentContent.slice(absoluteEndIdx);

        const trimmed = content.trim();
        const newContent = `${before}\n${trimmed}\n${after}`;

        if (newContent !== currentContent) {
            await this.app.vault.modify(activeFile, newContent);
        }
    }

    // Google OAuth認証
    async authenticate() {
        if (!this.settings.googleClientId || !this.settings.googleClientSecret) {
            new Notice('先にクライアントIDとシークレットを設定してください');
            return;
        }

        const PORT = 8080;
        const REDIRECT_URI = `http://localhost:${PORT}/callback`;
        const SCOPE = 'https://www.googleapis.com/auth/tasks';

        const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
            `client_id=${encodeURIComponent(this.settings.googleClientId)}&` +
            `redirect_uri=${encodeURIComponent(REDIRECT_URI)}&` +
            `response_type=code&` +
            `scope=${encodeURIComponent(SCOPE)}&` +
            `access_type=offline&` +
            `prompt=consent`;

        try {
            const http = (window as any).require('http');
            const server = http.createServer(async (req: any, res: any) => {
                if (req.url?.startsWith('/callback')) {
                    const url = new URL(req.url, `http://localhost:${PORT}`);
                    const code = url.searchParams.get('code');

                    if (code) {
                        try {
                            await this.exchangeCodeForToken(code, REDIRECT_URI);
                            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                            res.end('<h1>✅ 認証成功!</h1><p>このタブを閉じてObsidianに戻ってください。</p><script>setTimeout(() => window.close(), 2000);</script>');
                            new Notice('認証に成功しました!');
                        } catch (error) {
                            res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                            res.end('<h1>❌ 認証失敗</h1><p>エラーが発生しました。</p>');
                            new Notice('認証に失敗しました');
                        }
                        setTimeout(() => server.close(), 3000);
                    }
                }
            });

            server.listen(PORT, () => {
                window.open(authUrl, '_blank');
                new Notice('ブラウザで認証を完了してください');
            });

            setTimeout(() => {
                server.close();
            }, 60000);

        } catch (error) {
            console.error('httpモジュールが使えません:', error);
            new Notice('httpモジュールエラー: 手動認証は未実装');
        }
    }

    async exchangeCodeForToken(code: string, redirectUri: string) {
        const url = 'https://oauth2.googleapis.com/token';
        const body = new URLSearchParams({
            code: code,
            client_id: this.settings.googleClientId,
            client_secret: this.settings.googleClientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code'
        });

        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString()
        });

        if (!response.ok) throw new Error('トークン取得失敗');

        const data = await response.json();
        this.settings.googleAccessToken = data.access_token;
        this.settings.googleRefreshToken = data.refresh_token;
        await this.saveSettings();
    }

    async refreshAccessToken() {
        const url = 'https://oauth2.googleapis.com/token';
        const body = new URLSearchParams({
            client_id: this.settings.googleClientId,
            client_secret: this.settings.googleClientSecret,
            refresh_token: this.settings.googleRefreshToken,
            grant_type: 'refresh_token'
        });

        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString()
        });

        if (!response.ok) throw new Error('トークンリフレッシュ失敗');

        const data = await response.json();
        this.settings.googleAccessToken = data.access_token;
        await this.saveSettings();
    }
}

class GoogleTasksSettingTab extends PluginSettingTab {
    plugin: GoogleTasksSyncPlugin;

    constructor(app: App, plugin: GoogleTasksSyncPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();

        containerEl.createEl('h2', { text: 'Google Tasks Sync' });

        new Setting(containerEl)
            .setName('Google Client ID')
            .addText(text => text
                .setValue(this.plugin.settings.googleClientId)
                .onChange(async (value) => {
                    this.plugin.settings.googleClientId = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Google Client Secret')
            .addText(text => text
                .setValue(this.plugin.settings.googleClientSecret)
                .onChange(async (value) => {
                    this.plugin.settings.googleClientSecret = value;
                    await this.plugin.saveSettings();
                }));

        const isAuthorized = !!this.plugin.settings.googleAccessToken;
        new Setting(containerEl)
            .setName('Google認証')
            .setDesc(isAuthorized ? '✅ 認証済み' : '❌ 未認証')
            .addButton(button => button
                .setButtonText(isAuthorized ? '再認証' : '認証する')
                .setCta()
                .onClick(() => {
                    this.plugin.authenticate();
                }));

        new Setting(containerEl)
            .setName('デイリーノートフォルダ')
            .setDesc('このフォルダ以下のファイルのみを同期対象とします（例: 01-Daily notes）。')
            .addText(text => text
                .setPlaceholder('Example: 01-Daily notes')
                .setValue(this.plugin.settings.dailyNoteFolder)
                .onChange(async (value) => {
                    this.plugin.settings.dailyNoteFolder = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('タスクリストID')
            .setDesc('同期するタスクリストのID。下のボタンで一覧を確認し、IDをコピーして貼り付けてください。')
            .addText(text => text
                .setPlaceholder('@default')
                .setValue(this.plugin.settings.taskListId)
                .onChange(async (value) => {
                    this.plugin.settings.taskListId = value;
                    await this.plugin.saveSettings();
                }));

        const listContainer = containerEl.createDiv();
        new Setting(containerEl)
            .setName('タスクリスト一覧を確認')
            .setDesc('アカウントにあるタスクリストの一覧とIDを表示します')
            .addButton(button => button
                .setButtonText('リスト取得')
                .onClick(async () => {
                    listContainer.empty();
                    listContainer.createEl('p', { text: '取得中...' });
                    try {
                        const lists = await this.plugin.fetchTaskLists();
                        listContainer.empty();
                        if (lists.length === 0) {
                            listContainer.createEl('p', { text: 'タスクリストが見つかりませんでした。' });
                            return;
                        }

                        const table = listContainer.createEl('table', {
                            cls: 'google-tasks-list-table',
                            attr: { style: 'width: 100%; border-collapse: collapse; margin-top: 10px;' }
                        });

                        const header = table.createEl('tr');
                        header.createEl('th', { text: 'リスト名 (Title)', attr: { style: 'text-align: left; border-bottom: 1px solid var(--background-modifier-border); padding: 5px;' } });
                        header.createEl('th', { text: 'ID', attr: { style: 'text-align: left; border-bottom: 1px solid var(--background-modifier-border); padding: 5px;' } });

                        lists.forEach((list: any) => {
                            const row = table.createEl('tr');
                            row.createEl('td', { text: list.title, attr: { style: 'padding: 5px; border-bottom: 1px solid var(--background-modifier-border);' } });

                            const idCell = row.createEl('td', { attr: { style: 'padding: 5px; border-bottom: 1px solid var(--background-modifier-border); font-family: monospace;' } });
                            idCell.createEl('span', { text: list.id });

                            const copyBtn = idCell.createEl('button', { text: 'Copy', attr: { style: 'margin-left: 10px; font-size: 0.8em; padding: 2px 8px;' } });
                            copyBtn.onclick = () => {
                                navigator.clipboard.writeText(list.id);
                                new Notice(`IDをコピーしました: ${list.title}`);
                                this.plugin.settings.taskListId = list.id;
                                this.plugin.saveSettings();
                            };
                        });
                    } catch (error: any) {
                        listContainer.empty();
                        listContainer.createEl('p', { text: `エラー: ${error.message}`, attr: { style: 'color: var(--text-error);' } });
                    }
                }));

        new Setting(containerEl)
            .setName('挿入先の見出し')
            .setDesc('タスクを挿入するセクションの見出し (例: ### Task)')
            .addText(text => text
                .setPlaceholder('### Task')
                .setValue(this.plugin.settings.tasksHeading)
                .onChange(async (value) => {
                    this.plugin.settings.tasksHeading = value;
                    await this.plugin.saveSettings();
                }));

        containerEl.createEl('h3', { text: 'テンプレート設定サポート' });
        const templateDiv = containerEl.createDiv({ cls: 'google-tasks-sync-template-helper' });

        templateDiv.createEl('h4', { text: 'タスク挿入用コード' });
        templateDiv.createEl('p', {
            text: 'デイリーノート内でタスクを表示したい場所に貼り付けてください。（※貼り付けなくても、見出しさえあれば自動で追加されます）',
            attr: { style: 'font-size: 0.9em; opacity: 0.8; margin-bottom: 8px;' }
        });

        const copyBodyBtn = templateDiv.createEl('button', { text: 'コードをコピー' });
        copyBodyBtn.onclick = () => {
            const heading = this.plugin.settings.tasksHeading || '### Task';
            const content = `${heading}
<%* await app.commands.executeCommandById('obsidian-google-tasks-sync:insert-google-tasks'); '' %>
%%tasks-start%%
%%tasks-end%%`;

            navigator.clipboard.writeText(content).then(() => {
                new Notice('クリップボードにコピーしました！');
            });
        };
    }
}
