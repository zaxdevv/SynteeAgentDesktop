import type { SkillFolderUpdate } from '../shared/types';
import type { SubagentOverviewItem } from '../shared/types/subagentOverview';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- declaration shape is exported below as SynteeAPI.
declare const synteeAPI: {
    window: {
        hide: () => Promise<any>;
        minimize: () => Promise<any>;
        show: () => Promise<any>;
        maximizeToggle: () => Promise<any>;
        isMaximized: () => Promise<boolean>;
    };
    settings: {
        get: (key: string) => Promise<any>;
        set: (key: string, value: unknown) => Promise<any>;
        getAll: () => Promise<any>;
        getAutostartStatus: () => Promise<boolean>;
    };
    systemTheme: {
        isDark: () => Promise<boolean>;
        onChange: (cb: (isDark: boolean) => void) => () => Electron.IpcRenderer;
    };
    bgImage: {
        save: (data: Uint8Array, ext: string) => Promise<string | null>;
        list: () => Promise<{
            src: string;
            name: string;
            size: number;
            mtime: number;
        }[]>;
        load: (src: string) => Promise<string | null>;
        delete: (src: string) => Promise<boolean>;
        clear: () => Promise<boolean>;
    };
    sound: {
        save: (data: Uint8Array, ext: string, originalName?: string) => Promise<string | null>;
        list: () => Promise<{
            id: string;
            name: string;
            size: number;
            mtime: number;
        }[]>;
        load: (id: string) => Promise<string | null>;
        delete: (id: string) => Promise<boolean>;
        search: (query: string, page?: number, shortOnly?: boolean) => Promise<{
            results: {
                identifier: string;
                title: string;
                downloads: number;
                size: number;
            }[];
            total: number;
            page: number;
        }>;
        getFiles: (identifier: string) => Promise<{
            files: {
                name: string;
                length: string;
                size: number;
            }[];
            title: string;
        }>;
        fetchPreview: (identifier: string, filename: string) => Promise<string | null>;
        cancelPreview: () => Promise<boolean>;
        saveRemote: (identifier: string, filename: string, title: string) => Promise<string | null>;
    };
    fonts: {
        import: (data: Uint8Array, filename: string) => Promise<string | null>;
        list: () => Promise<{
            id: string;
            name: string;
            size: number;
            mtime: number;
        }[]>;
        read: (id: string) => Promise<string | null>;
        delete: (id: string) => Promise<boolean>;
    };
    auth: {
        login: () => Promise<any>;
        isLoggedIn: () => Promise<boolean>;
        me: () => Promise<any>;
        logout: () => Promise<any>;
        onLoggedIn: (cb: () => void) => () => Electron.IpcRenderer;
        onLoggedOut: (cb: () => void) => () => Electron.IpcRenderer;
        onLoginError: (cb: (err: {
            message: string;
        }) => void) => () => Electron.IpcRenderer;
    };
    profile: {
        update: (payload: {
            display_name?: string | null;
            avatar_url?: string | null;
            username?: string;
        }) => Promise<any>;
        checkUsername: (username: string) => Promise<any>;
        changePassword: (currentPassword: string, newPassword: string) => Promise<any>;
        listApiKeys: () => Promise<any>;
        createApiKey: (name: string) => Promise<any>;
        deleteApiKey: (keyId: string) => Promise<any>;
    };
    gateway: {
        fetchModels: () => Promise<any>;
        fetchModelStatus: () => Promise<any>;
        fetchProviderStatus: () => Promise<any>;
        isAvailable: () => Promise<boolean>;
    };
    billing: {
        balance: () => Promise<any>;
        transactions: (params?: {
            limit?: number;
            offset?: number;
        }) => Promise<any>;
        summary: (params?: {
            hours?: number;
        }) => Promise<any>;
        timeseries: (params?: {
            hours?: number;
        }) => Promise<any>;
        breakdown: (params?: {
            hours?: number;
            by?: "model" | "provider" | "status" | "format";
        }) => Promise<any>;
        plan: () => Promise<any>;
        openTopup: () => Promise<any>;
    };
    stats: {
        overview: (params?: {
            hours?: number;
        }) => Promise<any>;
    };
    messenger: {
        connect: () => Promise<{
            ok: boolean;
        }>;
        disconnect: () => Promise<{
            ok: boolean;
        }>;
        wsSend: (envelope: {
            type: string;
            data: Record<string, unknown>;
        }) => Promise<{
            ok: boolean;
        }>;
        setActive: (conversationId: string | null) => Promise<{
            ok: boolean;
        }>;
        onEvent: (cb: (envelope: {
            type: string;
            data: Record<string, unknown>;
        }) => void) => () => Electron.IpcRenderer;
        friends: {
            list: () => Promise<any>;
            requests: () => Promise<any>;
            search: (username: string) => Promise<any>;
            request: (username: string) => Promise<any>;
            accept: (userId: string) => Promise<any>;
            decline: (userId: string) => Promise<any>;
            unfriend: (userId: string) => Promise<any>;
            block: (userId: string) => Promise<any>;
            unblock: (userId: string) => Promise<any>;
            hide: (userId: string) => Promise<any>;
            unhide: (userId: string) => Promise<any>;
        };
        conversations: {
            list: () => Promise<any>;
            create: (otherId: string) => Promise<any>;
        };
        messages: {
            list: (conversationId: string, cursor?: string | null, limit?: number) => Promise<any>;
            send: (conversationId: string, payload: {
                message_type?: "text" | "code" | "image" | "file";
                body?: string | null;
                attachment_token?: string | null;
                attachment_filename?: string | null;
                attachment_mime?: string | null;
                attachment_size?: number | null;
                reply_to_id?: string | null;
            }) => Promise<any>;
            read: (conversationId: string, messageId: string) => Promise<any>;
            typing: (conversationId: string) => Promise<any>;
            react: (conversationId: string, messageId: string, emoji: string) => Promise<any>;
            delete: (conversationId: string, messageId: string) => Promise<any>;
            search: (q: string, conversationId?: string) => Promise<any>;
        };
        attachments: {
            upload: (file: File) => Promise<any>;
            fetch: (conversationId: string, messageId: string) => Promise<any>;
        };
        shares: {
            shareChat: (chatId: string, recipientId: string) => Promise<{
                ok: true;
                share: unknown;
            } | {
                error: string;
            }>;
            importShare: (shareId: string) => Promise<{
                chatId: string;
                messages: unknown[];
                title: string;
            } | {
                error: string;
            }>;
        };
        global: {
            list: (cursor?: string | null, limit?: number) => Promise<any>;
            send: (payload: {
                message_type?: "text" | "code" | "image" | "file";
                body?: string | null;
                attachment_token?: string | null;
                attachment_filename?: string | null;
                attachment_mime?: string | null;
                attachment_size?: number | null;
                reply_to_id?: string | null;
            }) => Promise<any>;
            read: (messageId: string) => Promise<any>;
            unread: () => Promise<any>;
            react: (messageId: string, emoji: string) => Promise<any>;
            delete: (messageId: string) => Promise<any>;
            typing: () => Promise<any>;
            fetchAttachment: (messageId: string) => Promise<any>;
            shareChat: (chatId: string) => Promise<{
                ok: true;
                message: unknown;
            } | {
                error: string;
            }>;
        };
    };
    audioDevices: {
        startMonitor: () => Promise<Array<{
            id: string;
            name: string;
            isDefault: boolean;
            level: number;
        }>>;
        stopMonitor: () => Promise<boolean>;
        list: () => Promise<Array<{
            id: string;
            name: string;
            isDefault: boolean;
            level: number;
        }>>;
        onUpdate: (cb: (devices: Array<{
            id: string;
            name: string;
            isDefault: boolean;
            level: number;
        }>) => void) => () => Electron.IpcRenderer;
        onStopped: (cb: () => void) => () => Electron.IpcRenderer;
    };
    audioVisualizer: {
        start: (deviceId: string | null) => Promise<{
            deviceId: string;
            name: string;
            sampleRate: number;
            channels: number;
        }>;
        stop: () => Promise<boolean>;
        setAgc: (enabled: boolean) => Promise<boolean>;
        onFrame: (cb: (frame: {
            level: number;
            bands: number[];
            bass: number;
            mid: number;
            treble: number;
            timestamp: number;
            muted: boolean;
        } | null) => void) => () => Electron.IpcRenderer;
        onStopped: (cb: () => void) => () => Electron.IpcRenderer;
    };
    system: {
        info: () => Promise<any>;
        logError: (message: string, stack?: string) => Promise<any>;
    };
    overlay: {
        show: () => Promise<any>;
        hide: () => Promise<any>;
        getDisplays: () => Promise<any>;
        captureScreen: () => Promise<any>;
        analyze: (params: {
            imageBase64: string;
            prompt: string;
            action: string;
        }) => Promise<any>;
        saveScreenshot: (base64: string) => Promise<any>;
    };
    notification: {
        show: () => Promise<any>;
        hide: () => Promise<any>;
        action: (payload: {
            id: string;
            actionId: string;
            type: string;
            chatId?: string;
            reqId?: string;
        }) => void;
        setInteractive: (v: boolean) => void;
        captureScreen: () => Promise<string | null>;
        onPush: (cb: (payload: import("../shared/types").NotificationPayload) => void) => () => Electron.IpcRenderer;
        onDismissAll: (cb: () => void) => () => Electron.IpcRenderer;
    };
    activity: {
        onStep: (cb: (step: {
            type: string;
            toolName?: string;
            toolArgs?: Record<string, unknown>;
            content?: string;
            success?: boolean;
            msgId?: string;
            callId?: string;
            pendingCallId?: string;
            chatId?: string;
        }) => void) => () => Electron.IpcRenderer;
        onToolProgress: (cb: (data: {
            msgId: string;
            chatId: string;
            toolName: string;
            stage: string;
            detail?: string;
            filesProcessed?: number;
            filesTotal?: number;
        }) => void) => () => Electron.IpcRenderer;
        onRunStatus: (cb: (data: {
            chatId: string;
            status: string;
            msgId?: string;
            error?: string;
        }) => void) => () => Electron.IpcRenderer;
        onHide: (cb: () => void) => () => Electron.IpcRenderer;
        onShow: (cb: () => void) => () => Electron.IpcRenderer;
    };
    spotlight: {
        show: () => Promise<any>;
        hide: () => Promise<any>;
        expand: () => Promise<any>;
        collapse: () => Promise<any>;
        quickAsk: (query: string, chatId?: string) => Promise<any>;
        newChat: () => Promise<any>;
        openChat: (chatId: string) => Promise<any>;
        openSettings: (section?: string) => Promise<any>;
        getHistory: () => Promise<string[]>;
        addHistory: (query: string) => Promise<any>;
        clearHistory: () => Promise<any>;
    };
    trayMenu: {
        hide: () => Promise<any>;
        action: (actionId: string) => Promise<any>;
        getMeta: () => Promise<{
            version: string;
        }>;
        getPluginItems: () => Promise<Array<{
            pluginId: string;
            label: string;
            command?: string;
            type: "item" | "separator";
        }>>;
        onPluginItemsChanged: (cb: (items: Array<{
            pluginId: string;
            label: string;
            command?: string;
            type: "item" | "separator";
        }>) => void) => () => Electron.IpcRenderer;
        pluginAction: (pluginId: string, label: string, command?: string) => Promise<any>;
    };
    dots: {
        list: () => Promise<import("../shared/types").Dot[]>;
        get: (dotId: string) => Promise<import("../shared/types").Dot | null>;
        create: (input: {
            name: string;
            icon: string;
            color: string;
            purpose: string;
            rules?: string;
            schedule?: {
                kind: "cron" | "interval";
                value: string;
            };
            watchPaths?: string[];
            webhookEnabled?: boolean;
            modelId?: string | null;
            modelProvider?: string | null;
        }) => Promise<{
            ok: boolean;
            dot?: import("../shared/types").Dot;
            error?: string;
        }>;
        update: (dotId: string, patch: Partial<import("../shared/types").DotConfig>) => Promise<{
            ok: boolean;
            dot?: import("../shared/types").Dot;
            error?: string;
        }>;
        delete: (dotId: string) => Promise<{
            ok: boolean;
        }>;
        runNow: (dotId: string) => Promise<{
            ok: boolean;
            reason?: string;
        }>;
        getRuns: (dotId: string, limit?: number) => Promise<import("../shared/types").DotRun[]>;
        unreadCounts: (pairs: Array<{
            dotId: string;
            since: number;
        }>) => Promise<Record<string, number>>;
        getWebhookUrl: (dotId: string) => Promise<string | null>;
        getSettings: () => Promise<import("../shared/types").DotSettings>;
        setSettings: (patch: Partial<import("../shared/types").DotSettings>) => Promise<import("../shared/types").DotSettings>;
    };
    browser: {
        importSources: () => Promise<import("../shared/browserImport").BrowserImportSource[]>;
        importData: (options: import("../shared/browserImport").BrowserImportOptions) => Promise<import("../shared/browserImport").BrowserImportResult>;
        importedData: (profileId: string, kind: "bookmarks" | "history", query: string, offset: number) => Promise<import("../shared/browserImport").BrowserDataPage>;
        chromeProfiles: () => Promise<{
            available: boolean;
            profiles: Array<{
                id: string;
                name: string;
            }>;
        }>;
        chromeOpen: (profileId: string, url?: string) => Promise<{
            ok: boolean;
            error?: string;
        }>;
        registerTab: (tabId: string, webContentsId: number) => Promise<boolean>;
        unregisterTab: (tabId: string) => Promise<boolean>;
        navigate: (tabId: string, url: string) => Promise<boolean>;
        back: (tabId: string) => Promise<boolean>;
        forward: (tabId: string) => Promise<boolean>;
        reload: (tabId: string) => Promise<boolean>;
        newTab: (url?: string) => Promise<string>;
        closeTab: (tabId: string) => Promise<boolean>;
        selectTab: (tabId: string) => Promise<boolean>;
        profilesList: () => Promise<{
            profiles: Array<{
                id: string;
                name: string;
            }>;
            activeId: string;
        }>;
        profilesCreate: (name: string) => Promise<{
            id: string;
            name: string;
        }>;
        profilesSwitch: (id: string) => Promise<boolean>;
        profilesDelete: (id: string) => Promise<{
            activeId: string;
        }>;
        getState: () => Promise<{
            tabs: Array<{
                tabId: string;
                webContentsId: number;
                url: string;
                title: string;
                loading: boolean;
                canGoBack: boolean;
                canGoForward: boolean;
                favicon?: string;
                discarded?: boolean;
                partition?: string;
            }>;
            activeTabId: string | null;
        }>;
        setVisibleTab: (tabId: string | null) => Promise<boolean>;
        getCacheSize: () => Promise<number>;
        clearCache: () => Promise<boolean>;
        onTabState: (cb: (state: {
            tabs: Array<{
                tabId: string;
                webContentsId: number;
                url: string;
                title: string;
                loading: boolean;
                canGoBack: boolean;
                canGoForward: boolean;
                favicon?: string;
                discarded?: boolean;
                partition?: string;
            }>;
            activeTabId: string | null;
        }) => void) => () => Electron.IpcRenderer;
        onModeChanged: (cb: (info: {
            chatId: string;
            enabled: boolean;
        }) => void) => () => Electron.IpcRenderer;
        extList: () => Promise<Array<{
            id: string;
            name: string;
            version: string;
            description?: string;
            source: "webstore" | "local";
            enabled: boolean;
            dir: string;
        }>>;
        extInstallWebStore: (input: string) => Promise<{
            ok: boolean;
            info?: {
                id: string;
                name: string;
                version: string;
            };
            error?: string;
            canceled?: boolean;
        }>;
        extInstallLocal: (mode: "file" | "folder") => Promise<{
            ok: boolean;
            info?: {
                id: string;
                name: string;
                version: string;
            };
            error?: string;
            canceled?: boolean;
        }>;
        extRemove: (extId: string) => Promise<boolean>;
        extToggle: (extId: string, enabled: boolean) => Promise<boolean>;
    };
    goal: {
        get: (chatId: string) => Promise<import("../shared/types/goal").ChatGoal | null>;
        set: (chatId: string, goal: import("../shared/types/goal").ChatGoal | null) => Promise<import("../shared/types/goal").ChatGoal | null>;
    };
    taskSummary: {
        onChanged: (cb: (event: {
            chatId: string;
            state: import("../shared/types/taskSummary").TaskSummaryState;
        }) => void) => () => Electron.IpcRenderer;
        get: (chatId: string) => Promise<import("../shared/types/taskSummary").TaskSummaryState>;
        update: (chatId: string, patch: import("../shared/types/taskSummary").TaskSummaryPatch) => Promise<import("../shared/types/taskSummary").TaskSummaryState>;
        addPin: (chatId: string, text: string, messageId?: string) => Promise<import("../shared/types/taskSummary").TaskSummaryState>;
        removePin: (chatId: string, id: string) => Promise<import("../shared/types/taskSummary").TaskSummaryState>;
    };
    chat: {
        create: (incognito?: boolean, mode?: "code" | "work", projectId?: string, model?: {
            modelId?: string;
            modelProvider?: string;
            reasoningValue?: string;
        }) => Promise<any>;
        getAll: () => Promise<any>;
        setActive: (chatId: string | null) => Promise<any>;
        getActive: () => Promise<string | null>;
        previewSystemPrompt: (chatId?: string) => Promise<{
            ok: boolean;
            prompt?: string;
            error?: string;
        }>;
        getMessages: (chatId: string) => Promise<any>;
        getMessagesPage: (chatId: string, limit?: number, beforeCreatedAt?: number, beforeId?: string) => Promise<{
            messages: import("../shared/types").Message[];
            hasMore: boolean;
        }>;
        send: (params: {
            chatId: string;
            content: string;
            displayContent?: string;
            slashCommand?: {
                name: string;
                args: string;
            };
            incognito?: boolean;
            userMsgId?: string;
            /** Explicit recovery of the last task's saved draft; main validates it. */
            resumePersistence?: import("../shared/assistants").PersistenceResumeRequest;
            planningMode?: boolean;
            askMode?: boolean;
            imageMode?: boolean;
            /** Тумблер «Управление браузером»: browser_* тулы + request_access. */
            browserMode?: boolean;
            mode?: "code" | "work";
            oneShotSkill?: {
                name: string;
                instructions: string;
            };
            oneShotAllowedTools?: string[];
            oneShotMode?: "ask" | "plan" | "code";
            /** Уровень мышления из UI на момент отправки (source of truth для main). */
            reasoningValue?: string;
            attachments?: import("../shared/types").Attachment[];
            /** Реплай-цитаты: сообщения, на которые отвечает эта отправка. */
            replyTo?: import("../shared/types").ReplyTarget[];
            /** §orchestration — one-turn оркестрация (/orchestrate): роли моделей
             *  на ОДИН запрос. Планировщика снимает main (текущая модель чата);
             *  reviewer не задан → main явно подставляет планировщика.
             *  Несовместимые режимы (Ask/Plan/image) main отклоняет броском —
             *  renderer показывает причину в блоке оркестрации. */
            orchestration?: import("../shared/orchestration").OrchestrationSelection;
            orchestrationResume?: import("../shared/orchestration").OrchestrationResume;
        }) => Promise<any>;
        delete: (chatId: string) => Promise<any>;
        rename: (chatId: string, title: string) => Promise<any>;
        pin: (messageId: string) => Promise<any>;
        unpin: (messageId: string) => Promise<any>;
        editMessage: (messageId: string, content: string, iterTexts?: string[]) => Promise<boolean>;
        setMessageHidden: (messageId: string, hidden: boolean) => Promise<boolean>;
        deleteMessage: (messageId: string) => Promise<boolean>;
        reloadClient: () => Promise<any>;
        stop: (chatId?: string) => Promise<any>;
        getLiveState: (chatId: string) => Promise<any>;
        archive: (chatId: string, archived: boolean) => Promise<any>;
        pinChat: (chatId: string, pinned: boolean) => Promise<any>;
        setColor: (chatId: string, color: string | null) => Promise<any>;
        duplicate: (chatId: string) => Promise<any>;
        export: (chatId: string, format: "txt" | "md") => Promise<any>;
        getQueue: (chatId: string) => Promise<any>;
        queueRemove: (chatId: string, queueId: string) => Promise<any>;
        queueReorder: (chatId: string, queueIds: string[]) => Promise<any>;
        steer: (chatId: string, text: string, steerId: string, attachments?: unknown[]) => Promise<any>;
        steerCancel: (chatId: string, steerId: string) => Promise<any>;
        getSessionTimeline: (chatId: string) => Promise<any>;
        getLastTurnFilesChanged: (chatId: string) => Promise<any>;
        rewindTo: (chatId: string, userMessageId: string) => Promise<any>;
        redo: (chatId: string, rewindMessageId: string) => Promise<any>;
        canRedo: (chatId: string, rewindMessageId: string) => Promise<any>;
        getLastTurnChanges: (chatId: string) => Promise<import("../shared/types").LastTurnChanges | null>;
        getTurnChanges: (chatId: string, userMessageId?: string) => Promise<import("../shared/types").LastTurnChanges | null>;
        getSessionTurnChanges: (chatId: string) => Promise<Record<string, import("../shared/types").LastTurnChanges>>;
        getCheckpointFileDiffs: (chatId: string, userMessageId: string) => Promise<Array<{
            filePath: string;
            original: string;
            modified: string;
            added: number;
            deleted: number;
            created: boolean;
        }>>;
        undoLastTurnFiles: (chatId: string) => Promise<{
            restored?: number;
            failed?: string[];
            error?: string;
        }>;
        undoFile: (chatId: string, path: string) => Promise<{
            success?: boolean;
            error?: string;
        }>;
        undoCheckpointFiles: (chatId: string, userMessageId: string) => Promise<{
            restored?: number;
            failed?: string[];
            error?: string;
        }>;
        undoCheckpointFile: (chatId: string, userMessageId: string, path: string) => Promise<{
            success?: boolean;
            error?: string;
        }>;
        getConsumedPerFileUndoPaths: (chatId: string, userMessageId: string) => Promise<string[]>;
        getLastRewind: (chatId: string) => Promise<{
            rewindMessageId: string;
            createdAt: number;
        } | null>;
        compact: (chatId: string, args?: string) => Promise<any>;
        compactCancel: (chatId: string) => Promise<any>;
        fork: (chatId: string, title?: string) => Promise<any>;
        snapshotCreate: (chatId: string, name: string) => Promise<any>;
        snapshotList: (chatId: string) => Promise<any>;
        sideSend: (params: {
            parentChatId: string;
            content: string;
            sideMessages: unknown[];
        }) => Promise<any>;
        searchHistory: (query: string, limit?: number) => Promise<Array<{
            source: "memory" | "messages" | "summaries" | "agent_logs" | "pinned";
            content: string;
            score: number;
            chatId?: string;
            chatTitle?: string;
            messageId?: string;
            role?: string;
            date?: number;
        }>>;
        getModes: (chatId: string) => Promise<{
            planningMode: boolean;
            imageMode: boolean;
            askMode: boolean;
        }>;
        setModes: (chatId: string, modes: {
            planningMode: boolean;
            imageMode: boolean;
            askMode: boolean;
        }) => Promise<any>;
        setPlanningMode: (chatId: string, val: boolean) => Promise<any>;
        setImageMode: (chatId: string, val: boolean) => Promise<any>;
        onImageModeChanged: (cb: (info: {
            chatId: string;
            enabled: boolean;
        }) => void) => () => Electron.IpcRenderer;
        onOrchestrationProgress: (cb: (event: {
            chatId: string;
            msgId: string;
            progress: import("../shared/orchestration").OrchestrationProgress;
        }) => void) => () => Electron.IpcRenderer;
        setAskMode: (chatId: string, val: boolean) => Promise<any>;
        getBrowserMode: (chatId: string) => Promise<boolean>;
        setBrowserMode: (chatId: string, val: boolean) => Promise<any>;
        /** Per-chat модель: null = глобальное назначение role:'main'. */
        getModel: (chatId: string) => Promise<{
            modelId: string;
            modelProvider: string;
        } | null>;
        setModel: (chatId: string, modelId: string | null, modelProvider: string | null) => Promise<any>;
        /** Per-chat уровень мышления: null = глобальный settings.reasoningValue. */
        getReasoning: (chatId: string) => Promise<string | null>;
        setReasoning: (chatId: string, value: string | null) => Promise<any>;
        getDraft: (chatId: string) => Promise<string>;
        setDraft: (chatId: string, draft: string) => Promise<any>;
        getInputHistory: (chatId: string) => Promise<string[]>;
    };
    projects: {
        pickWorkdir: () => Promise<any>;
        pickNewWorkdir: () => Promise<any>;
        create: (workdir: string) => Promise<any>;
        getAll: () => Promise<any>;
        rename: (id: string, name: string) => Promise<any>;
        delete: (id: string, deleteChats: boolean) => Promise<any>;
        getById: (id: string) => Promise<any>;
        touch: (id: string) => Promise<any>;
        setVerificationCommand: (id: string, command: string | null) => Promise<any>;
        setContextFiles: (id: string, files: string[], autoDiscover: boolean, disabledDiscoveryFiles?: string[]) => Promise<any>;
        setAppearance: (id: string, color: string, icon: string) => Promise<any>;
    };
    extensions: {
        setActiveProject: (projectId: string | null) => Promise<any>;
    };
    memory: {
        getAll: (filter?: unknown) => Promise<any>;
        save: (entry: unknown) => Promise<any>;
        delete: (id: string) => Promise<any>;
        search: (params: unknown) => Promise<any>;
        pin: (id: string, pinned: boolean) => Promise<any>;
        setImportance: (id: string, importance: number) => Promise<any>;
        stats: () => Promise<any>;
        prune: (maxAgeDays?: number, minImportance?: number) => Promise<any>;
        reindex: () => Promise<any>;
        extractOutcomes: (params?: {
            chatId?: string;
            projectId?: string;
        }) => Promise<any>;
        pruneAgentLogs: (maxAgeDays?: number) => Promise<any>;
        getCategories: (projectId?: string) => Promise<any>;
        createCategory: (input: unknown) => Promise<any>;
        deleteCategory: (id: string) => Promise<any>;
    };
    graph: {
        get: (projectId: string, opts?: unknown) => Promise<any>;
        stats: (projectId: string) => Promise<any>;
        rebuild: (projectId: string) => Promise<any>;
        deleteNode: (id: string) => Promise<any>;
        pinNode: (id: string, pinned: boolean) => Promise<any>;
        pruneIsolated: (projectId?: string) => Promise<any>;
    };
    agent: {
        run: (query: string) => Promise<any>;
        cancel: (id?: string) => Promise<any>;
        list: () => Promise<any>;
        overview: (chatId: string) => Promise<SubagentOverviewItem[]>;
        get: (id: string) => Promise<any>;
        children: (parentId: string) => Promise<any>;
        clearChat: (chatId: string) => Promise<any>;
        getSettings: () => Promise<any>;
        loadLocalModel: (role: string) => Promise<{
            model: string;
            contextLength?: number;
        }>;
        setSettings: (s: unknown) => Promise<any>;
        getPermissions: () => Promise<any>;
        setAutoPermissions: (auto: unknown) => Promise<any>;
        getProjectPermissions: (projectId: string) => Promise<any>;
        setProjectPermissions: (projectId: string, override: unknown) => Promise<any>;
        onConfirm: (cb: (data: {
            reqId: string;
            toolName: string;
            args: unknown;
            dangerLevel?: string;
            dangerReason?: string;
            previewDiff?: string;
        }) => void) => (_: unknown, data: unknown) => void;
        offConfirm: (wrapper: (...args: unknown[]) => void) => void;
        confirmResponse: (reqId: string, approved: boolean, always?: "session" | "project" | "global", toolWide?: boolean) => void;
        onConfirmDismiss: (cb: (reqId: string) => void) => () => Electron.IpcRenderer;
        onQuestion: (cb: (data: {
            reqId: string;
            questions: unknown[];
            chatId: string;
            msgId: string;
        }) => void) => (_: unknown, data: unknown) => void;
        offQuestion: (wrapper: (...args: unknown[]) => void) => void;
        questionResponse: (reqId: string, answers: unknown[]) => void;
        onQuestionDismiss: (cb: (reqId: string) => void) => () => Electron.IpcRenderer;
    };
    protectedVars: {
        list: () => Promise<import("../shared/types/protectedVars").ProtectedVarMeta[]>;
        save: (input: import("../shared/types/protectedVars").ProtectedVarSaveInput) => Promise<{
            ok: true;
            meta: import("../shared/types/protectedVars").ProtectedVarMeta;
        } | {
            ok: false;
            error: string;
        }>;
        delete: (id: string) => Promise<boolean>;
    };
    codex: {
        status: () => Promise<any>;
        login: () => Promise<any>;
        loginManual: (input: string) => Promise<any>;
        cancelLogin: () => Promise<any>;
        import: () => Promise<any>;
        logout: () => Promise<any>;
        refresh: () => Promise<any>;
        models: () => Promise<any>;
        onAuthChanged: (cb: (state: unknown) => void) => () => Electron.IpcRenderer;
    };
    providers: {
        getAll: () => Promise<any>;
        lmStudioStatus: () => Promise<boolean>;
        save: (provider: unknown) => Promise<any>;
        delete: (id: string) => Promise<any>;
        restoreGateway: () => Promise<any>;
        testKey: (providerId: string, provider?: unknown) => Promise<any>;
        fetchModels: (providerId: string) => Promise<any>;
    };
    context: {
        inspect: (chatId: string) => Promise<import("../shared/types/contextControls").ContextInspection>;
        getPreferences: (chatId: string) => Promise<import("../shared/types/contextControls").ContextPreferences>;
        setPreferences: (chatId: string, patch: Partial<import("../shared/types/contextControls").ContextPreferences>) => Promise<import("../shared/types/contextControls").ContextPreferences>;
        setMessageHidden: (chatId: string, messageId: string, hidden: boolean) => Promise<boolean>;
        setMessagePinned: (chatId: string, messageId: string, pinned: boolean) => Promise<boolean>;
        estimateInput: (params: {
            text: string;
        }) => Promise<any>;
        calculate: (chatId: string) => Promise<any>;
    };
    models: {
        getAll: () => Promise<any>;
        saveCustom: (model: unknown, alias?: string) => Promise<any>;
        setAlias: (providerId: string, modelId: string, name: string) => Promise<any>;
        deleteCustom: (modelId: string, providerId: string) => Promise<any>;
        getAssignments: () => Promise<any>;
        setAssignment: (assignment: unknown) => Promise<any>;
        getParams: () => Promise<any>;
        setParams: (params: unknown) => Promise<any>;
        getRecent: () => Promise<any>;
        addRecent: (modelId: string, providerId: string) => Promise<any>;
        getPinned: () => Promise<any>;
        togglePin: (modelId: string, providerId: string) => Promise<any>;
    };
    on: <Args extends unknown[]>(channel: string, callback: (...args: Args) => void) => () => void;
    off: (channel: string, _callback: (...args: unknown[]) => void) => void;
    once: (channel: string, callback: (...args: unknown[]) => void) => void;
    debug: {
        streamTest: () => Promise<any>;
        openDevTools: () => Promise<any>;
    };
    image: {
        generate: (params: unknown) => Promise<any>;
        getSettings: () => Promise<any>;
        setSettings: (s: unknown) => Promise<any>;
    };
    shell: {
        openPath: (path: string) => Promise<any>;
        showItemInFolder: (path: string) => Promise<any>;
        getExtensionsPaths: () => Promise<any>;
    };
    pty: {
        detectShells: () => Promise<any>;
        create: (params: {
            chatId: string;
            shell: string;
            cwd?: string;
            source?: "user" | "agent";
            title?: string;
        }) => Promise<any>;
        list: (chatId: string) => Promise<any>;
        write: (sessionId: string, data: string) => Promise<any>;
        resize: (sessionId: string, cols: number, rows: number) => Promise<any>;
        kill: (sessionId: string) => Promise<any>;
        consumePreMount: (sessionId: string) => Promise<any>;
        getMeta: (sessionId: string) => Promise<any>;
        attach: (sessionId: string) => Promise<any>;
        detach: (sessionId: string) => void;
        ack: (sessionId: string, bytes: number) => void;
    };
    fs: {
        getWorkdir: (chatId: string) => Promise<any>;
        listDirectory: (params: {
            root: string;
            relPath?: string;
            maxEntries?: number;
        }) => Promise<any>;
        readFile: (params: {
            root: string;
            relPath: string;
            maxBytes?: number;
        }) => Promise<any>;
        searchFiles: (params: {
            root: string;
            query: string;
            maxResults?: number;
            scopeId?: string;
        }) => Promise<any>;
        cancelSearch: (scopeId: string) => void;
        writeFile: (params: {
            root: string;
            relPath: string;
            content: string;
        }) => Promise<any>;
        checkFilesExist: (params: {
            root: string;
            relPaths: string[];
        }) => Promise<any>;
        statPath: (absPath: string) => Promise<{
            exists: boolean;
            isDir: boolean;
            isFile: boolean;
            size: number;
            resolved: string;
        }>;
    };
    gitSync: {
        getState: () => Promise<any>;
        checkNow: () => Promise<any>;
        apply: (projectId: string) => Promise<any>;
        later: (projectId: string) => Promise<any>;
        onState: (cb: (state: import("../shared/types").GitSyncState) => void) => () => Electron.IpcRenderer;
    };
    git: {
        status: (workdir: string) => Promise<any>;
        diff: (params: {
            workdir: string;
            file?: string;
            staged?: boolean;
        }) => Promise<any>;
        show: (params: {
            workdir: string;
            hash: string;
            file?: string;
        }) => Promise<any>;
        log: (params: {
            workdir: string;
            limit?: number;
        }) => Promise<any>;
        branch: (workdir: string) => Promise<any>;
        isRepo: (workdir: string) => Promise<any>;
        add: (params: {
            workdir: string;
            files: string[];
        }) => Promise<any>;
        reset: (params: {
            workdir: string;
            files: string[];
        }) => Promise<any>;
        discard: (params: {
            workdir: string;
            files: string[];
            untracked: boolean;
        }) => Promise<any>;
        diffStat: (params: {
            workdir: string;
            file?: string;
            staged?: boolean;
        }) => Promise<any>;
        commit: (params: {
            workdir: string;
            message: string;
            amend?: boolean;
        }) => Promise<any>;
        push: (params: {
            workdir: string;
            remote?: string;
            branch?: string;
        }) => Promise<any>;
        pull: (params: {
            workdir: string;
            remote?: string;
            branch?: string;
        }) => Promise<any>;
        fetch: (params: {
            workdir: string;
            remote?: string;
        }) => Promise<any>;
        fileVersions: (params: {
            workdir: string;
            file: string;
            ref?: string;
        }) => Promise<any>;
        showFiles: (params: {
            workdir: string;
            hash: string;
        }) => Promise<any>;
        branchList: (workdir: string, all?: boolean) => Promise<any>;
        refreshBranches: (workdir: string) => Promise<any>;
        checkout: (params: {
            workdir: string;
            branch: string;
            remote?: boolean;
        }) => Promise<any>;
        branchCreate: (params: {
            workdir: string;
            branch: string;
            checkout?: boolean;
        }) => Promise<any>;
        stash: (params: {
            workdir: string;
            message?: string;
        }) => Promise<any>;
        stashPop: (params: {
            workdir: string;
        }) => Promise<any>;
        stashList: (workdir: string) => Promise<any>;
        logFile: (params: {
            workdir: string;
            file: string;
            limit?: number;
        }) => Promise<any>;
        repoSummary: (workdir: string) => Promise<any>;
        graph: (params: {
            workdir: string;
            limit?: number;
        }) => Promise<any>;
        generateCommitMessage: (params: {
            workdir: string;
            lang?: "ru" | "en";
        }) => Promise<any>;
        commitAndPush: (params: {
            workdir: string;
            message: string;
            includeUnstaged?: boolean;
            push?: boolean;
        }) => Promise<any>;
    };
    skills: {
        getAll: (params?: {
            projectId?: string;
            chatId?: string;
        }) => Promise<any>;
        setState: (params: {
            skillId: string;
            state: unknown;
            source: "builtin" | "user" | "project";
        }) => Promise<any>;
        setFolderState: (params: SkillFolderUpdate) => Promise<any>;
        reload: () => Promise<any>;
        installFromUrl: (params: {
            url: string;
            scope: "global" | {
                workdir: string;
            };
        }) => Promise<any>;
    };
    commands: {
        list: (params?: {
            projectWorkdir?: string;
            chatId?: string;
        }) => Promise<any>;
        reload: () => Promise<any>;
    };
    mcp: {
        getAll: (params?: {
            projectId?: string;
            chatId?: string;
        }) => Promise<any>;
        save: (config: unknown) => Promise<any>;
        delete: (id: string) => Promise<any>;
        connect: (serverId: string) => Promise<any>;
        disconnect: (serverId: string) => Promise<any>;
        reconnect: (serverId: string) => Promise<any>;
        setServerState: (params: {
            serverId: string;
            projectId?: string;
            enabled?: boolean;
            scope?: unknown;
            toolTimeoutSeconds?: number;
        }) => Promise<any>;
        setServersEnabled: (params: {
            serverIds: string[];
            projectId?: string;
            enabled: boolean;
        }) => Promise<any>;
        setToolState: (params: {
            serverId: string;
            projectId?: string;
            toolFullName: string;
            state: unknown;
        }) => Promise<any>;
        setServerToolApproval: (params: {
            serverId: string;
            projectId?: string;
            toolFullNames: string[];
            requireApproval: boolean;
        }) => Promise<any>;
        installDirect: (params: {
            name: string;
            transport: "stdio" | "sse" | "streamable-http";
            command?: string;
            args?: string[];
            env?: Record<string, string>;
            url?: string;
            headers?: Record<string, string>;
            scope: "global" | {
                workdir: string;
            };
        }) => Promise<any>;
        updateServer: (params: {
            serverId: string;
            env?: Record<string, string>;
            args?: string[];
        }) => Promise<any>;
    };
    plugins: {
        getAll: (params?: {
            projectId?: string;
            chatId?: string;
        }) => Promise<any>;
        checkPython: () => Promise<{
            found: boolean;
            exe?: string;
            version?: string;
        }>;
        installDeps: (params: {
            pluginId: string;
        }) => Promise<{
            ok: boolean;
            error?: string;
            output?: string;
        }>;
        setState: (params: {
            pluginId: string;
            enabled?: boolean;
            scope?: unknown;
            consented?: boolean;
        }) => Promise<any>;
        reload: (pluginId: string) => Promise<any>;
        uninstall: (params: {
            pluginId: string;
            source: "global" | "project";
            dir?: string;
        }) => Promise<any>;
        installFromFolder: (params?: {
            scope?: "global" | {
                workdir: string;
            };
        }) => Promise<any>;
        getPaths: () => Promise<any>;
        executeCommand: (params: {
            chatId: string;
            pluginId: string;
            name: string;
            args: string;
            text: string;
        }) => Promise<any>;
        uiMessage: (params: {
            pluginId: string;
            data: unknown;
        }) => Promise<any>;
        uiCall: (params: {
            pluginId: string;
            method: string;
            args?: Record<string, unknown>;
        }) => Promise<any>;
        beforeSend: (params: {
            chatId: string;
            content: string;
        }) => Promise<any>;
        panelLifecycle: (params: {
            pluginId: string;
            panelId: string;
            action: "opened" | "closed";
        }) => Promise<any>;
        themeChanged: (params: {
            theme: string;
            accentColor: string;
        }) => Promise<any>;
        openDevTools: () => Promise<any>;
        saveReply: (params: {
            chatId: string;
            text: string;
        }) => Promise<any>;
        setConfig: (params: {
            pluginId: string;
            values: Record<string, unknown>;
        }) => Promise<any>;
        search: (params: {
            query: string;
        }) => Promise<Array<{
            pluginId: string;
            providerId: string;
            label: string;
            items: Array<{
                id: string;
                label: string;
                sub?: string;
                icon?: string;
            }>;
        }>>;
        searchClick: (params: {
            pluginId: string;
            providerId: string;
            item: {
                id: string;
                label: string;
                sub?: string;
                icon?: string;
            };
        }) => Promise<any>;
        autocomplete: (params: {
            text: string;
        }) => Promise<{
            pluginId: string;
            trigger: string;
            suggestions: Array<{
                label: string;
                insertText?: string;
                command?: string;
            }>;
        } | null>;
        contextMenuClick: (params: {
            pluginId: string;
            itemId: string;
            payload: {
                messageId: string;
                chatId: string;
                content: string;
                selection?: string;
            };
        }) => Promise<any>;
        notificationAction: (params: {
            pluginId: string;
            command: string;
        }) => Promise<any>;
        inputAction: (params: {
            pluginId: string;
            actionId: string;
        }) => Promise<any>;
        iframeCall: (params: {
            pluginId: string;
            method: string;
            args?: Record<string, unknown>;
        }) => Promise<{
            ok: boolean;
            result?: unknown;
            error?: string;
        }>;
    };
    marketplace: {
        searchMcp: (params: {
            query: string;
            limit?: number;
            cursor?: string;
        }) => Promise<any>;
        cancelMcpSearch: () => Promise<any>;
        searchSkills: (params: {
            query: string;
            page?: number;
            perPage?: number;
        }) => Promise<any>;
        cancelSkillsSearch: () => Promise<any>;
        getSkillReadme: (params: {
            fullName: string;
        }) => Promise<any>;
        buildMcpInstruction: (params: unknown) => Promise<any>;
        buildSkillInstruction: (params: unknown) => Promise<any>;
        buildMcpUrlInstruction: (params: {
            url: string;
            scope: "global" | {
                workdir: string;
            };
        }) => Promise<any>;
    };
    mentions: {
        search: (params: {
            workdir?: string;
            query: string;
            limit?: number;
            chatId?: string;
        }) => Promise<any>;
        startIndexing: (workdir: string) => Promise<any>;
        stopIndexing: (workdir: string) => Promise<any>;
    };
    attachments: {
        readFile: (params: {
            path: string;
        }) => Promise<any>;
        saveImageFromBase64: (params: {
            chatId: string;
            base64: string;
            mime?: string;
            suggestedName?: string;
        }) => Promise<any>;
        saveFileFromPath: (params: {
            chatId: string;
            sourcePath: string;
        }) => Promise<any>;
        deleteFile: (params: {
            path: string;
        }) => Promise<any>;
        pickFile: () => Promise<any>;
        resolveDropPath: (params: {
            name: string;
            dir?: string;
        }) => Promise<any>;
        repairDraft: (params: {
            chatId: string;
            attachments: unknown[];
        }) => Promise<any>;
        cleanupOrphans: (params: {
            chatId: string;
        }) => Promise<any>;
        getPathForFile: (file: File) => string;
    };
    draft: {
        getAttachments: (chatId: string) => Promise<any>;
        setAttachments: (chatId: string, attachments: import("../shared/types").Attachment[]) => Promise<any>;
        clearAttachments: (chatId: string) => Promise<any>;
    };
    voice: {
        show: () => Promise<any>;
        hide: () => Promise<any>;
        transcribe: (audio: Float32Array, opts?: {
            modelSize?: "tiny" | "base";
        }) => Promise<string>;
        transcribeGroq: (audioData: ArrayBuffer) => Promise<string>;
        status: (modelSize?: string) => Promise<{
            status: string;
            cached: boolean;
            modelSize: string;
            modelId: string;
            displaySize: string;
        }>;
        download: (modelSize?: string) => Promise<{
            ok: boolean;
            error?: string;
        }>;
        onProgress: (cb: (info: {
            stage: string;
            progress?: number;
            message?: string;
        }) => void) => () => Electron.IpcRenderer;
        onStatus: (cb: (info: {
            status: string;
            cached: boolean;
            modelSize: string;
            modelId: string;
            displaySize: string;
        }) => void) => () => Electron.IpcRenderer;
        tts: (text: string) => Promise<string>;
        sendQuery: (text: string) => Promise<void>;
    };
    updates: {
        check: () => Promise<import("../shared/types").UpdateState>;
        getStatus: () => Promise<import("../shared/types").UpdateState>;
        getHistory: (params?: {
            channel?: string;
            limit?: number;
        }) => Promise<import("../shared/types").ChangelogEntry[]>;
        dismiss: (version: string) => Promise<import("../shared/types").UpdateState>;
        quitAndInstall: () => Promise<import("../shared/types").QuitAndInstallResult>;
        onStateChanged: (cb: (state: import("../shared/types").UpdateState) => void) => () => Electron.IpcRenderer;
    };
    clipboard: {
        writeText: (text: string) => Promise<boolean>;
        readText: () => Promise<string>;
    };
    assistants: {
        getSettings: () => Promise<import("../shared/assistants").AssistantsSettings>;
        getPersistenceCheckpoint: (chatId: string) => Promise<import("../shared/assistants").PersistenceCheckpointStatus | null>;
        updateSettings: (patch: Partial<import("../shared/assistants").AssistantsSettings>) => Promise<import("../shared/assistants").AssistantsSettings>;
        getLog: (since?: number, limit?: number) => Promise<import("../shared/assistants").AssistantLogEntry[]>;
        getStats: () => Promise<import("../shared/assistants").AgentStatsMap>;
        getHardware: () => Promise<import("../shared/assistants").AssistantHardwareAssessment>;
        getStatus: () => Promise<import("../shared/assistants").AssistantRuntimeStatus>;
        setup: () => Promise<{
            ok: boolean;
            error?: string;
        }>;
        onSetupProgress: (cb: (p: {
            phase: string;
            percent: number;
            error?: string;
        }) => void) => () => Electron.IpcRenderer;
    };
    projectMap: {
        getGraph: (projectId: string, opts?: import("../shared/projectMap").GetGraphOptions) => Promise<import("../shared/projectMap").CodeMapGraph>;
        getFileGraph: (projectId: string, filePath: string) => Promise<import("../shared/projectMap").CodeMapGraph>;
        getStatus: (projectId: string) => Promise<import("../shared/projectMap").CodeMapStatus>;
        getSemanticStatus: (projectId: string) => Promise<import("../shared/projectMap").CodeMapSemanticStatus>;
        getStats: (projectId: string) => Promise<import("../shared/projectMap").CodeMapStatus & {
            files: number;
        }>;
        listStats: () => Promise<import("../shared/projectMap").ProjectMapProjectStats[]>;
        getAutoInfo: () => Promise<import("../shared/projectMap").ProjectMapAutoInfo>;
        getSemanticDevice: () => Promise<{
            requested: string;
            active: string | null;
        }>;
        findNodes: (projectId: string, query: string, limit?: number) => Promise<import("../shared/projectMap").CodeMapNode[]>;
        getNeighbors: (projectId: string, nodeId: string) => Promise<import("../shared/projectMap").CodeMapNeighbors>;
        getFileDeps: (projectId: string, filePath: string) => Promise<{
            imports: import("../shared/projectMap").CodeMapEdge[];
            importedBy: import("../shared/projectMap").CodeMapEdge[];
        }>;
        rebuild: (projectId: string) => Promise<{ status: 'queued' | 'already-running' | 'already-queued' }>;
        ensure: (projectId: string) => Promise<boolean>;
        setActiveProject: (projectId: string | null) => Promise<boolean>;
        onProgress: (cb: (p: import("../shared/projectMap").CodeMapProgress) => void) => () => void;
    };
};
export type SynteeAPI = typeof synteeAPI;
export {};
