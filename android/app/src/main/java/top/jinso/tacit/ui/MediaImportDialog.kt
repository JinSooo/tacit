package top.jinso.tacit.ui

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.net.Uri
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.i18n.AppLang
import top.jinso.tacit.media.*
import top.jinso.tacit.ui.components.*
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime

internal fun ComponentActivity.showMediaShare(uris: List<Uri?>) {
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    val model = ViewModelProvider(this)[MediaShareModel::class.java]
    val app = application as TacitApp
    model.open(uris, intent.type)
    setContent {
        val appearance by app.prefs.appearance.collectAsState()
        ProvideUiLocalization {
            TacitTheme(appearance) {
                MediaImportDialog(app, model, { model.close(); finish() })
            }
        }
    }
}

@Composable
internal fun RelatedMediaLinks(
    app: TacitApp, ids: List<String>, privateTarget: Boolean, open: (MediaTarget) -> Unit,
    reading: RenderedConversation? = null,
) {
    val first = ids.firstOrNull() ?: return
    val media by app.media.items.collectAsState()
    val pick = rememberMediaPicker(app, first, privateTarget) { open(MediaTarget(it.id)) }
    val links = remember(media, ids) { media.orEmpty().filter { item -> item.batch.attachments.any { it in ids } } }
    val paragraphs = if (privateTarget) null else reading?.paragraphs
    val speech = remember(paragraphs) {
        paragraphs?.let { rows -> lazy { rows.map { it.line.text } } }
    }
    for (item in links) key(item.id) {
        val phrase = if (speech != null && !item.batch.private && item.kind != MediaKind.AUDIO) {
            rememberMediaMatches(item, speech).firstOrNull()
        } else null
        val label = if (item.batch.private) uiStrings().text(R.string.media_private_link) else item.heading
        DetailLink(if (phrase == null) label else label + "\n" + uiStrings().text(R.string.media_same_phrase, phrase.phrase)) {
            open(MediaTarget(item.id, phrase?.phrase.orEmpty(), phrase?.frame))
        }
    }
    Row(Modifier.fillMaxWidth().heightIn(min = MobileLayout.control.dp)
        .clickable(enabled = LocalContentActive.current, role = Role.Button) { pick() },
        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(PhIcons.Attach, null, Modifier.size(19.dp), tint = tacitColors.accent)
        Text(uiStrings().text(R.string.media_attach_link), style = MaterialTheme.typography.bodyLarge, color = tacitColors.accent)
    }
}

@Composable
internal fun rememberMediaPicker(app: TacitApp, attachTo: String? = null, privateTarget: Boolean = false,
                                 onOpen: (MediaItem) -> Unit): () -> Unit {
    val activity = LocalActivity.current as ComponentActivity
    val model = remember(activity) { ViewModelProvider(activity)[MediaShareModel::class.java] }
    val picker = rememberLauncherForActivityResult(PickLocalMedia) { uris ->
        if (uris.isNotEmpty()) model.open(uris, attachTo = attachTo, privateTarget = privateTarget)
    }
    MediaImportDialog(app, model, model::close, onOpen)
    return { picker.launch(arrayOf("image/*", "audio/*", "video/*")) }
}

internal val MediaKind.label get() = when (this) {
    MediaKind.IMAGE -> R.string.media_image
    MediaKind.AUDIO -> R.string.media_audio
    MediaKind.VIDEO -> R.string.media_video
}

internal val MediaItem.statusLabel get() = when (state) {
    MediaState.PROCESSING -> R.string.media_processing
    MediaState.FAILED -> when (failure) {
        MediaFailure.MODEL -> R.string.media_model_needed
        MediaFailure.MEMORY -> R.string.media_low_memory
        else -> R.string.media_analysis_failed
    }
    else -> R.string.saved
}

@Composable
private fun MediaTime(form: ImportForm, select: (LocalDateTime) -> Unit) {
    val context = LocalContext.current
    val format = uiFormat()
    val at = form.occurredAt.toInstant().toEpochMilli()
    val wall = form.occurredAt.toLocalDateTime()
    var choosingDate by remember { mutableStateOf<Boolean?>(null) }
    FlowRow(Modifier.fillMaxWidth(), itemVerticalAlignment = Alignment.CenterVertically) {
        Text(uiStrings().text(R.string.media_time), Modifier.weight(1f))
        TextAction(format.calendarDate(at, true), { choosingDate = true })
        TextAction(format.clock(at), { choosingDate = false })
    }
    val date = choosingDate ?: return
    DisposableEffect(context, date) {
        val dialog = if (date) DatePickerDialog(context, { _, year, month, day ->
            select(LocalDate.of(year, month + 1, day).atTime(wall.toLocalTime()))
        }, wall.year, wall.monthValue - 1, wall.dayOfMonth).apply {
            datePicker.maxDate = System.currentTimeMillis()
        } else TimePickerDialog(context, { _, hour, minute ->
            select(wall.toLocalDate().atTime(LocalTime.of(hour, minute)))
        }, wall.hour, wall.minute, format.lang == AppLang.ZH || android.text.format.DateFormat.is24HourFormat(context))
        dialog.setOnDismissListener { choosingDate = null }
        dialog.show()
        onDispose { dialog.setOnDismissListener(null); dialog.dismiss() }
    }
}

@Composable
private fun MediaImportDialog(
    app: TacitApp, model: MediaShareModel, close: () -> Unit, onOpen: ((MediaItem) -> Unit)? = null,
) {
    val state by model.form.collectAsState()
    val form = state ?: return
    val items by app.media.items.collectAsState()
    val saved = remember(items) { items.orEmpty().associateBy(MediaItem::id) }
    val s = uiStrings()
    val scope = rememberCoroutineScope()
    var failed by remember { mutableStateOf(false) }
    val busy = form.copying != null
    val editing = form.batch == null && form.rows.any { it.problem == null }
    val future = form.occurredAt.toInstant().toEpochMilli() > System.currentTimeMillis()
    TacitDialogSurface({ if (!busy) close() }) { inset ->
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = inset, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(s.text(if (!editing) R.string.media_files else if (form.attachTo != null) R.string.media_attach else R.string.media_save),
                Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
            if (form.rows.size > 1) Caption(s.quantity(R.plurals.media_count, form.rows.size, form.rows.size))
            LazyColumn(Modifier.heightIn(max = if (editing) 140.dp else 340.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                itemsIndexed(form.rows) { index, row ->
                    val item = row.savedId?.let(saved::get)
                    val status = when {
                        form.copying == index -> R.string.media_saving
                        row.problem == CopyProblem.DELETED || (row.savedId != null && item == null) -> R.string.media_deleted
                        row.problem == CopyProblem.UNSUPPORTED -> R.string.media_unsupported
                        row.problem == CopyProblem.NO_SPACE -> R.string.media_no_space
                        row.problem == CopyProblem.UNREADABLE -> R.string.media_unreadable
                        row.duplicate -> R.string.media_duplicate
                        item != null -> item.statusLabel
                        form.batch != null -> R.string.media_pending
                        else -> null
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            val fallback = s.text(row.selection.kind?.label ?: R.string.media_unnamed)
                            Text(row.selection.name.ifBlank {
                                if (form.rows.size > 1) s.text(R.string.media_numbered, fallback, index + 1) else fallback
                            },
                                maxLines = 2, overflow = TextOverflow.Ellipsis)
                            if (status != null) Caption(s.text(status), color = if (row.problem != null ||
                                item?.state == MediaState.FAILED) tacitColors.attention else tacitColors.muted)
                        }
                        if (!busy && (row.problem == CopyProblem.NO_SPACE || row.problem == CopyProblem.UNREADABLE)) {
                            TextAction(s.text(R.string.retry), { model.save(index) })
                        }
                        if (!busy && item != null) {
                            if (item.state.retry) TextAction(s.text(R.string.retry), {
                                scope.launch {
                                    failed = withContext(Dispatchers.IO) { runCatching { app.media.retry(item.id) }.isFailure }
                                }
                            })
                            if (onOpen != null) TextAction(s.text(R.string.open), { close(); onOpen(item) },
                                color = tacitColors.accent)
                        }
                    }
                }
            }
            if (editing) {
                OutlinedTextField(form.title, { model.edit { copy(title = it) } }, Modifier.fillMaxWidth(),
                    label = { Text(s.text(R.string.media_title)) }, singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next))
                OutlinedTextField(form.body, { model.edit { copy(body = it) } }, Modifier.fillMaxWidth(),
                    label = { Text(s.text(R.string.media_body)) }, maxLines = 4)
                MediaTime(form) { time -> model.edit { selectTime(time) } }
                if (form.missingClockTime || future) {
                    Caption(s.text(if (form.missingClockTime) R.string.media_missing_time else R.string.media_future),
                        color = tacitColors.attention)
                }
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(form.private, enabled = !form.privateTarget, role = Role.Switch) {
                    model.edit { copy(private = it) }
                }, verticalAlignment = Alignment.CenterVertically) {
                    Text(s.text(R.string.private_record), Modifier.weight(1f))
                    Switch(form.private, onCheckedChange = null, enabled = !form.privateTarget)
                }
                Caption(s.text(R.string.media_local))
            }
            if (busy) ProgressLine()
            if (failed) Caption(s.text(R.string.save_failed), color = tacitColors.attention)
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                itemVerticalAlignment = Alignment.CenterVertically) {
                TextAction(s.text(when {
                    busy -> R.string.media_stop
                    editing -> R.string.cancel
                    else -> R.string.close
                }), close)
                if (editing) PrimaryButton(s.text(R.string.save), { model.save() }, enabled = !form.missingClockTime && !future)
            }
        }
    }
}
