import * as path from 'path'
import { open, stat as fsStat, readdir as fsReaddir, mkdir as fsMkdir, writeFile as fsWriteFile } from 'fs/promises'
import { app } from 'electron'
import type { BrowserWindow } from 'electron'
import type Store from 'electron-store'
import { getAllChats, getProjectById, getAllProjects, getChatModel, getChatSummary, getMessagesPage, getChatWorkdirContext } from '../../core/db'
import { stripAttachTokens } from '../../shared/attachmentMarkdown'
import { stripPlanTags } from '../../shared/planParser'
import { getToolSettings, isToolDisabled } from '../../shared/toolSettings'
import { isImageMime, isTextMime, mimeFromExt } from '../../shared/mentions'
import { ImageRequestBudget } from '../../shared/imageFormat'
import { normalizeImageForVision } from '../services/imageDownscale'
import { modelSupportsVisionByHeuristic } from '../../core/ai/visionSupport'
import { getMcpManager } from '../../core/mcp/McpManager'
import type { Attachment, AttachmentProcessingResult } from '../../shared/types'
import { decodeAttachmentText, previewAttachmentText } from '../../core/context/attachmentText'
import { compactStoredProjectScan } from '../../core/projectMap/projectScan'

// Match the input limits of mentions.ipc, independently of the renderer's metadata.
const MAX_TEXT_BYTES = 5 * 1024 * 1024
const MAX_IMAGE_INPUT_BYTES = 25 * 1024 * 1024

function attachmentMime(filePath: string, mime?: string): string {
  const type = mime?.split(';', 1)[0].trim().toLowerCase()
  return !type || type === 'application/octet-stream' || type === 'binary/octet-stream'
    ? mimeFromExt(filePath)
    : type
}

function isTextAttachment(filePath: string, mime: string): boolean {
  if (isTextMime(mime) || /^application\/(?:[\w.-]+\+(?:json|xml)|javascript|x-yaml|yaml|toml)$/.test(mime)) return true
  // Additional common text files missing from the shared extension map. Unknown binaries stay path-only.
  return mime === 'application/octet-stream' &&
    /^(?:readme|license|makefile|dockerfile|.+\.(?:log|csv|tsv|jsonl|ndjson|mjs|cjs|ps1|bat|cmd|diff|patch|rst|conf|properties))$/i.test(path.basename(filePath))
}

/** Never read beyond the checked size, even if the file grows after stat(). */
async function readAttachmentBytes(filePath: string, size: number, limit: number): Promise<Buffer> {
  const changed = 'Размер файла изменился. Прикрепите файл заново.'
  if (!Number.isSafeInteger(size) || size < 0 || size > limit) throw new Error(changed)
  const handle = await open(filePath, 'r')
  try {
    const current = await handle.stat()
    if (!current.isFile() || current.size !== size) throw new Error(changed)
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset)
      if (!bytesRead) throw new Error(changed)
      offset += bytesRead
    }
    if ((await handle.stat()).size !== size) throw new Error(changed)
    return bytes
  } finally {
    await handle.close()
  }
}

  /**
   * Обработка вложений перед запуском агента:
   *  - Текстовые файлы инлайним в content (с лимитом 5МБ).
   *  - Картинки: vision-модель → direct pass (imageParts, без путей в
   *    content — модель видит пиксели сама). Text-only → только пути в
   *    content, модель сама вызывает analyze_image тул когда нужно.
   *  - Бинарные — только путь+имя+размер.
   *
   * Для vision direct pass эмитим agent:tool_progress с toolName
   * 'vision_recognition' — renderer показывает shimmer «Распознаю
   * изображения...» вместо обычного «Думаю...».
   *
   * Возвращает { content, result, imageParts } — augmented content,
   * структурированный результат (для БД) и imageParts для прямого пасса.
   */
export async function processAttachmentsAndStream(store: Store,
    win: BrowserWindow | null,
    chatId: string,
    msgId: string,
    content: string,
    attachments: Attachment[],
    contextWindow = 200_000,
  ): Promise<{ content: string; result: AttachmentProcessingResult | null; imageParts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail?: string } }> }> {
    if (attachments.length === 0) return { content, result: null, imageParts: [] }

    const startedAt = Date.now()

    const textBlocks: string[] = []
    let textBudget = Math.min(16_000, Math.max(256, Math.floor(contextWindow * 0.08)))
    const processedFiles: Array<{
      name: string
      kind: string
      status: 'text_inlined' | 'image_described' | 'binary_path' | 'error' | 'skipped'
      size?: number
      detail?: string
      description?: string
    }> = []
    let hasErrors = false

    // ── Vision capability check: если основная модель поддерживает vision,
    //    передаём картинки напрямую (без промежуточного описания через vision-модель).
    //    ВНИМАНИЕ: storeData из runChatSend НЕ доступен тут (processAttachmentsAndStream —
    //    сиблинг runChatSend, не вложенная функция). Используем store.get() напрямую.
    const modelAssignments = store.get('modelAssignments') as Array<{ role: string; modelId: string; providerId: string }> | undefined
    let mainAssignment = modelAssignments?.find(a => a.role === 'main')
    // Per-chat модель: если у чата задана своя — она важнее глобального
    // назначения main (решает, видит ли модель картинки напрямую).
    try {
      const chatModel = getChatModel(chatId)
      if (chatModel) mainAssignment = { role: 'main', modelId: chatModel.modelId, providerId: chatModel.modelProvider }
    } catch { /* ok */ }

    // Эвристика vision-способности вынесена в src/core/ai/visionSupport.ts —
    // общий модуль: используется и здесь (вложения), и в тулe analyze_image
    // (core/tools/image.ts). Решение «модель видит сама / нужна вспомогательная
    // vision-модель» всегда принимается одинаково, в одном месте.
    let mainModelSupportsVision = false
    if (mainAssignment) {
      mainModelSupportsVision = modelSupportsVisionByHeuristic(mainAssignment.providerId, mainAssignment.modelId)
    }
    const imageParts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail?: string } }> = []


    // ── Phase 1: Первый проход — некартинки (последовательно, быстрый I/O) ──
    // Индекс относится ко всем результатам, не к позиции в списке картинок.
    const imageAtts: Array<{ att: Attachment; index: number; filePath: string; size: number }> = []

    for (const att of attachments) {
      // ── Ссылка на чат (@пикер): инлайним титул + summary + последние
      //    сообщения — модель понимает, на какой чат ссылается юзер
      //    («@чат про рефакторинг — что там решили?»). ──
      if (att.kind === 'chat') {
        if (!att.chatId) {
          processedFiles.push({ name: att.name, kind: att.kind, status: 'skipped', detail: 'Чат без ID (ссылка битая)' })
          continue
        }
        try {
          const chat = getAllChats().find(c => c.id === att.chatId)
          if (!chat) throw new Error('Чат не найден (удалён?)')
          const parts: string[] = [`Чат «${chat.title}» (${chat.messageCount ?? '?'} сообщений, обновлён ${new Date(chat.updatedAt).toLocaleString('ru')})`]
          const summary = getChatSummary(att.chatId)
          if (summary) parts.push(`Краткое содержание чата:\n${summary.slice(0, 2000)}${summary.length > 2000 ? '\n…(обрезано)' : ''}`)
          // Последние сообщения: getMessagesPage без курсора = новейшие N в ASC.
          // Берём с запасом (system-сообщения отфильтруются), slice(-6) — итог.
          const msgs = getMessagesPage(att.chatId, 12).messages.filter(m => m.role !== 'system').slice(-6)
          if (msgs.length > 0) {
            const dialog = msgs.map(m => {
              const who = m.role === 'user' ? 'Пользователь' : 'Ассистент'
              const clean = stripAttachTokens(stripPlanTags(m.content)).trim()
              return `${who}: ${clean.slice(0, 600)}${clean.length > 600 ? '…' : ''}`
            }).join('\n\n')
            parts.push(`Последние сообщения (${msgs.length}):\n${dialog}`)
          }
          textBlocks.push(`─── Чат: ${chat.title} ───\n${parts.join('\n\n')}\n─── Конец чата: ${chat.title} ───`)
          processedFiles.push({
            name: att.name,
            kind: att.kind,
            status: 'text_inlined',
            detail: `Чат: summary + ${Math.min(6, Math.max(0, (chat.messageCount ?? 0)))} последних сообщений инлайнено`,
          })
        } catch (e) {
          hasErrors = true
          const errMsg = (e as Error).message
          textBlocks.push(`[Ссылка на чат «${att.name}» недоступна: ${errMsg}]`)
          processedFiles.push({ name: att.name, kind: att.kind, status: 'error', detail: errMsg })
        }
        continue
      }

      // ── Ссылка на проект (@пикер): инлайним имя + workdir + projectContext
      //    (результат analyzeProject, сохранённый при создании) — модель
      //    получает контекст проекта без повторного анализа. ──
      if (att.kind === 'project') {
        if (!att.projectId) {
          processedFiles.push({ name: att.name, kind: att.kind, status: 'skipped', detail: 'Проект без ID (ссылка битая)' })
          continue
        }
        try {
          const proj = getProjectById(att.projectId)
          if (!proj) throw new Error('Проект не найден (удалён?)')
          const parts: string[] = [`Проект «${proj.name}»\nРабочая директория: ${proj.workdir}`]
          const projectContext = compactStoredProjectScan(proj.projectContext, proj.workdir)
          if (projectContext) {
            parts.push(`Контекст проекта (анализ при создании):\n${projectContext.slice(0, 4000)}${projectContext.length > 4000 ? '\n…(обрезано)' : ''}`)
          }
          if (proj.verificationCommand) parts.push(`Команда проверки: ${proj.verificationCommand}`)
          textBlocks.push(`─── Проект: ${proj.name} ───\n${parts.join('\n\n')}\n─── Конец проекта: ${proj.name} ───`)
          processedFiles.push({
            name: att.name,
            kind: att.kind,
            status: 'text_inlined',
            detail: `Проект: workdir${projectContext ? ' + контекст' : ''} инлайнено`,
          })
        } catch (e) {
          hasErrors = true
          const errMsg = (e as Error).message
          textBlocks.push(`[Ссылка на проект «${att.name}» недоступна: ${errMsg}]`)
          processedFiles.push({ name: att.name, kind: att.kind, status: 'error', detail: errMsg })
        }
        continue
      }

      // ── MCP-сервер, прикреплённый к сообщению (чип kind='mcp'): модель
      //    получает имя сервера и список его инструментов в контексте этого
      //    запроса (сервер включён, тулы уже в тулсете рана). ──
      if (att.kind === 'mcp') {
        let toolNames: string[] = []
        try {
          const { workdir: mcpWorkdir } = getChatWorkdirContext(chatId)
          const mcpProjectId = mcpWorkdir ? getAllProjects().find(p => p.workdir === mcpWorkdir)?.id : undefined
          toolNames = getMcpManager().getActiveToolsForChat({
            projectWorkdir: mcpWorkdir,
            projectId: mcpProjectId,
            isIncognito: false,
          })
            .filter(t => t.serverId === att.mcpServerId)
            .map(t => t.shortName)
        } catch { /* сервер ещё подключается — блок без списка тулов */ }
        const lines = [`MCP-сервер «${att.name}» прикреплён к этому запросу.`]
        lines.push(toolNames.length > 0
          ? `Инструменты сервера: ${toolNames.join(', ')}.`
          : 'Его инструменты доступны как mcp__<server>__<tool>, когда сервер подключён.')
        lines.push('Используй его инструменты, когда они уместны для задачи; остальное — обычным набором.')
        textBlocks.push(`─── ${lines.join('\n')} ───`)
        processedFiles.push({
          name: att.name,
          kind: att.kind,
          status: 'text_inlined',
          detail: toolNames.length > 0 ? `MCP: ${toolNames.length} тулов` : 'MCP-сервер',
        })
        continue
      }

      if (att.kind === 'skill' || att.kind === 'command' || !att.path) {
        processedFiles.push({
          name: att.name,
          kind: att.kind,
          status: 'skipped',
          detail: att.kind === 'skill' ? 'Скилл (обрабатывается отдельно)'
            : att.kind === 'command' ? 'Команда (обрабатывается отдельно)'
            : 'Без пути к файлу',
        })
        continue
      }

      try {
        const st = await fsStat(att.path)
        if (st.isDirectory()) {
          // Листинг содержимого: агент видит, что внутри, и может читать
          // файлы по пути (read_file) без дополнительных запросов к юзеру.
          let listing = ''
          let total = 0
          const dirPath = String(att.path ?? '')
          try {
            const entries = await fsReaddir(dirPath, { withFileTypes: true })
            const visible = entries.filter((e: { name: string }) =>
              !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'dist' && e.name !== 'out')
            total = visible.length
            const shown = visible.slice(0, 100)
            const lines = await Promise.all(shown.map(async (e: { name: string; isDirectory: () => boolean }) => {
              if (e.isDirectory()) return `- ${e.name}/`
              try {
                const sz = (await fsStat(path.join(dirPath, e.name))).size
                return `- ${e.name} (${(sz / 1024).toFixed(1)} KB)`
              } catch { return `- ${e.name}` }
            }))
            listing = lines.length > 0
              ? `\n${lines.join('\n')}${total > 100 ? `\n…и ещё ${total - 100} записей` : ''}`
              : '\n(пусто)'
          } catch { /* нет доступа — просто путь */ }
          textBlocks.push(`[Директория: ${att.name}] (путь: ${att.path}, записей: ${total})${listing}\nЧитай нужные файлы из директории по полному пути.`)
          processedFiles.push({ name: att.name, kind: att.kind, status: 'binary_path', size: 0, detail: `Директория (${total} записей, листинг в контексте)` })
          continue
        }
        if (!st.isFile()) throw new Error('Для вложения нужен обычный файл')
        const mime = attachmentMime(att.path, att.mime)
        if (att.kind === 'image' || isImageMime(mime)) {
          if (st.size > MAX_IMAGE_INPUT_BYTES) throw new Error('Изображение превышает лимит 25 МиБ')
          imageAtts.push({ att, index: processedFiles.length, filePath: att.path, size: st.size })
          processedFiles.push({ name: att.name, kind: 'image', status: 'image_described', size: st.size, description: '' })
        } else if (att.kind === 'video' || att.kind === 'audio' || /^(video|audio)\//.test(mime)) {
          const mediaKind = att.kind === 'video' || mime.startsWith('video/') ? 'video' : 'audio'
          const toolName = mediaKind === 'video' ? 'analyze_video' : 'analyze_audio'
          const disabled = isToolDisabled(toolName, getToolSettings(store))
          const detail = disabled
            ? `${toolName} выключен в настройках — содержимое не проанализировано.`
            : `Используй ${toolName} с этим локальным путём и вопросом пользователя; содержимое ещё не проанализировано. Нужна назначенная модель и поддерживаемый транспорт.`
          textBlocks.push(`[Прикреплён ${mediaKind === 'video' ? 'видеофайл' : 'аудиофайл'}: ${att.name}] (${(st.size / 1024).toFixed(1)} KB, путь: ${att.path})\n${detail}`)
          processedFiles.push({ name: att.name, kind: mediaKind, status: 'binary_path', size: st.size, detail })
        } else {
          const sizeLabel = `${(st.size / 1024).toFixed(1)} КиБ`
          const pathOnly = (reason: string) => {
            const detail = `${sizeLabel} — ${reason}. Передан только путь`
            textBlocks.push(`[Файл: ${att.name}; путь: ${att.path}. ${detail}]`)
            processedFiles.push({ name: att.name, kind: att.kind, status: 'binary_path', size: st.size, detail })
          }
          if (!isTextAttachment(att.path, mime)) {
            pathOnly('Двоичный или неизвестный формат')
            continue
          }
          if (st.size > MAX_TEXT_BYTES) {
            pathOnly('Размер превышает лимит превью 5 МиБ')
            continue
          }
          if (textBudget < 256) {
            pathOnly('Лимит превью вложений исчерпан')
            continue
          }
          const raw = await readAttachmentBytes(att.path, st.size, MAX_TEXT_BYTES)
          const decoded = decodeAttachmentText(raw, att.mime)
          if (!decoded.ok) {
            pathOnly(decoded.reason)
            continue
          }
          const preview = await previewAttachmentText(decoded.text, Math.min(8_000, textBudget) - 64)
          textBudget -= preview.tokens + 64
          textBlocks.push(`─── Файл: ${att.relPath || att.name}; полный путь: ${att.path} ───\n${preview.text}\n─── Конец ${preview.truncated ? 'превью' : 'файла'}: ${att.relPath || att.name} ───`)
          processedFiles.push({
            name: att.name,
            kind: att.kind,
            status: 'text_inlined',
            size: st.size,
            detail: `${sizeLabel}, ${decoded.encoding} — ` + (preview.truncated
              ? `текст обрезан, в превью ~${preview.tokens} токенов; полный файл доступен по пути`
              : 'текст передан полностью'),
          })
        }
      } catch (e) {
        hasErrors = true
        const errMsg = (e as Error).message
        textBlocks.push(`[Файл недоступен: ${att.name} — ${errMsg}]`)
        processedFiles.push({ name: att.name, kind: att.kind, status: 'error', detail: errMsg })
      }
    }

    // ── Phase 2: Обработка картинок ──
    // Если основная модель поддерживает vision — direct pass (без vision-модели).
    if (imageAtts.length > 0 && mainModelSupportsVision) {
      // Бюджет пикселей на сообщение: провайдеры считают лимиты на ВЕСЬ запрос
      // (≤2000 px на картинку, когда их несколько; ≤5 МБ base64 на картинку).
      // Раньше файл читался целиком без проверок: бинарь с именем *.png или
      // 4K-скриншот уходили в контекст как base64 и роняли запрос 400/413.
      const imageBudget = new ImageRequestBudget()
      for (const { att, index: attIdx, filePath, size } of imageAtts) {
        try {
          if (!filePath || !att.path) throw new Error('Вложение не содержит путь к файлу')
          const raw = await readAttachmentBytes(filePath, size, MAX_IMAGE_INPUT_BYTES)
          // Проверяем реальные байты и при необходимости УМЕНЬШАЕМ изображение
          // (Electron nativeImage, main-процесс) — вместо отказа делаем кадр,
          // который провайдер реально примет.
          const normalized = normalizeImageForVision(raw)
          if (!normalized.ok) throw new Error(normalized.error)
          const { bytes, mime, width, height, downscaled } = normalized.image
          const base64 = bytes.toString('base64')
          const payloadInfo = { base64Bytes: base64.length, width, height }
          const reason = imageBudget.reject(payloadInfo)
          if (reason) throw new Error(reason)
          imageBudget.accept(payloadInfo)
          imageParts.push({
            type: 'image_url',
            image_url: { url: `data:${mime};base64,${base64}`, detail: 'high' },
          })
          if (attIdx >= 0) {
            processedFiles[attIdx] = {
              ...processedFiles[attIdx],
              status: 'image_described',
              description: downscaled
                ? 'Передано напрямую в основную модель (уменьшено до лимитов vision)'
                : 'Передано напрямую в основную модель (vision)',
            }
          }
        } catch (e) {
          const errMsg = (e as Error).message
          textBlocks.push(`[Ошибка чтения изображения: ${att.name} — ${errMsg}]`)
          if (attIdx >= 0) {
            processedFiles[attIdx] = { ...processedFiles[attIdx], status: 'error', detail: errMsg }
          }
          hasErrors = true
        }
      }
      // Эмитим vision_recognition — для shimmer-индикатора «Распознаю изображения...»
      // (вместо убранного блока AttachmentProcessingBlock). Промоутит streamMsgId.
      if (imageParts.length > 0) {
        win?.webContents.send('agent:tool_progress', {
          msgId, chatId,
          toolName: 'vision_recognition',
          stage: 'analyzing',
          detail: `Распознаю ${imageParts.length} ${imageParts.length === 1 ? 'изображение' : 'изображений'}...`,
          ts: Date.now(),
        })
      }
      // Пути НЕ добавляем — модель уже видит пиксели через imageParts,
      // пути только сбивают её и заставляют вызывать analyze_image тул.
    } else if (imageAtts.length > 0) {
      // Text-only модель: НЕ делаем upfront-анализ через vision-модель.
      // Просто передаём пути картинок — модель сама вызовет analyze_image
      // тул с нужными параметрами (вопрос, фокус) когда ей понадобится.
      // Путь ведём на НОРМАЛИЗОВАННУЮ копию (≤2000 px, ≤ лимита байт): иначе
      // analyze_image упёрся бы в «image is too large» на 4K-скриншоте, а
      // исходник в workdir мог бы вообще не копироваться в draft-attachments.
      const pathLines: string[] = []
      for (const { att, index, filePath, size } of imageAtts) {
        try {
          const raw = await readAttachmentBytes(filePath, size, MAX_IMAGE_INPUT_BYTES)
          const normalized = normalizeImageForVision(raw)
          if (!normalized.ok) throw new Error(normalized.error)
          let modelPath = filePath
          if (normalized.image.downscaled) {
            const visionDir = path.join(app.getPath('userData'), 'draft-attachments', chatId)
            await fsMkdir(visionDir, { recursive: true })
            modelPath = path.join(visionDir, `vision-${pathHash(filePath)}${normalized.image.ext}`)
            await fsWriteFile(modelPath, normalized.image.bytes)
          }
          pathLines.push(`- ${att.name}: ${modelPath}`)
          processedFiles[index] = {
            ...processedFiles[index],
            status: 'image_described',
            description: 'Путь передан модели — analyze_image по требованию',
          }
        } catch (e) {
          const detail = (e as Error).message
          pathLines.push(`- ${att.name}: недоступно — ${detail}`)
          processedFiles[index] = { ...processedFiles[index], status: 'error', detail }
          hasErrors = true
        }
      }
      textBlocks.push(`[Прикреплённые изображения (доступны через analyze_image):]\n${pathLines.join('\n')}`)
    }

    // Собираем augmented content.
    // Если пользователь отправил ТОЛЬКО вложение (без текста) — content пустой,
    // и модель получала бы голый блок «[Прикреплённые изображения...]» без
    // задачи → часто отвечала «не вижу вложения». Подставляем дефолтную
    // инструкцию, чтобы у модели был явный повод обработать вложение
    // (analyze_image для картинок / ответ по содержимому файла).
    const baseContent = content.trim()
      ? content
      : 'Проанализируй прикреплённые вложения: опиши содержимое и дай ответ.'
    const augmentedContent = textBlocks.length > 0
      ? `${baseContent}\n\n${textBlocks.join('\n\n')}`
      : baseContent

    // Структурированный результат для сохранения в message
    const result: AttachmentProcessingResult = {
      files: processedFiles,
      totalProcessed: processedFiles.filter(f => f.status !== 'skipped' && f.status !== 'error').length,
      totalErrors: processedFiles.filter(f => f.status === 'error').length,
      totalImages: processedFiles.filter(f => f.status === 'image_described').length,
      ms: Date.now() - startedAt,
      hasErrors,
    }

    return { content: augmentedContent, result, imageParts }
  }

  /**
 * Короткий стабильный хэш пути: имя нормализованной копии вложения
 * переиспользуется между отправками, а не плодит дубликаты.
 */
export function pathHash(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}
