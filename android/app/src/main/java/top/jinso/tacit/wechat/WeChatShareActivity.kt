package top.jinso.tacit.wechat

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.core.content.IntentCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withContext
import top.jinso.tacit.MainActivity
import top.jinso.tacit.TacitApp
import top.jinso.tacit.data.SyncDestination
import top.jinso.tacit.data.WeChatImportCounts
import top.jinso.tacit.i18n.AppLocale
import top.jinso.tacit.media.inspectMedia
import top.jinso.tacit.media.mediaStreams
import top.jinso.tacit.media.routesToMedia
import top.jinso.tacit.ui.showMediaShare
import top.jinso.tacit.ui.TacitTheme
import java.io.IOException
import java.time.ZoneId

class WeChatShareActivity : ComponentActivity() {
    override fun attachBaseContext(newBase: Context) = super.attachBaseContext(AppLocale.wrapLegacy(newBase))

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // One chooser target even for mixed */* shares. Only inspect ambiguous binary attachments.
        val streams = intent.mediaStreams()
        if (intent.type == "application/octet-stream") {
            lifecycleScope.launch {
                val rows = withContext(Dispatchers.IO) { streams.map { inspectMedia(it, intent.type) } }
                if (routesToMedia(intent.type, rows)) showMediaShare(streams) else showChatShare()
            }
        } else if (routesToMedia(intent.type, emptyList())) showMediaShare(streams)
        else showChatShare()
    }

    private fun showChatShare() {
        val app = application as TacitApp
        val import = ViewModelProvider(this)[WeChatShareModel::class.java]
        import.load(intent.weChatUri(this))
        setContent {
            val state by import.state.collectAsState()
            val appearance by app.prefs.appearance.collectAsState()
            TacitTheme(appearance) {
                WeChatShareCard(
                    state, AppLocale.strings(this),
                    onChoose = import::choose,
                    onRename = import::rename,
                    onSave = { import.save(it) },
                    onCancel = ::finish,
                    onConnect = {
                        startActivity(Intent(this, MainActivity::class.java)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            .putExtra(MainActivity.OPEN_CONNECTION, true))
                        finish()
                    },
                )
            }
            LaunchedEffect(state) {
                if (state is WeChatShareState.Saved) {
                    delay(1_200)
                    finish()
                }
            }
        }
    }
}

private val shareTypes = setOf("application/zip", "application/x-zip-compressed", "application/octet-stream")

private fun Intent.weChatUri(context: Context): Uri? {
    if (type !in shareTypes) return null
    val uri = runCatching {
        when (action) {
            Intent.ACTION_SEND -> IntentCompat.getParcelableExtra(this, Intent.EXTRA_STREAM, Uri::class.java)
            // One export arrives as a one-item list; several files are not one chat export.
            Intent.ACTION_SEND_MULTIPLE ->
                IntentCompat.getParcelableArrayListExtra(this, Intent.EXTRA_STREAM, Uri::class.java)?.singleOrNull()
            else -> null
        }
    }.getOrNull()
    if (uri?.scheme != "content") return null
    val authority = uri.authority?.substringAfterLast('@') ?: return null
    if (authority == "${context.packageName}.fileprovider" ||
        context.packageManager.resolveContentProvider(authority, 0)?.packageName == context.packageName) return null
    return uri
}

internal sealed interface WeChatShareState {
    data object Loading : WeChatShareState
    data object Connect : WeChatShareState
    data object NotChat : WeChatShareState
    data object OnlyMedia : WeChatShareState
    data object Saving : WeChatShareState
    data object Failed : WeChatShareState
    data class Saved(val result: WeChatImportCounts) : WeChatShareState
    data class Form(
        val destination: SyncDestination,
        val batch: WeChatBatch,
        val memory: WeChatMemory,
        val choice: WeChatOwnerChoice? = null,
        val enteredName: String? = null,
        /** The chat the Hub recognized from messages it already holds; a starting value, still editable. */
        val hubChat: String? = null,
    ) : WeChatShareState {
        val asksWho = memory.asksWho(batch.speakers)
        val otherSpeakers = batch.others(memory.withOwnerChoice(batch.speakers, choice).knownOwners(batch.speakers))
        val matched = if (!asksWho || choice != null) memory.matchingChat(otherSpeakers) else null
        val asksName get() = (!asksWho || choice != null) && matched == null

        /** Answers "who are you" only when the Hub's matches leave a single answer. */
        fun withHubMatch(match: WeChatChatMatch): Form {
            val owners = batch.speakers.filter { match.speakers[it] == true }
            val answer = when {
                choice != null || !asksWho -> choice
                owners.size == 1 -> WeChatOwnerChoice(owners.single())
                owners.isEmpty() && batch.speakers.all { match.speakers[it] == false } -> WeChatOwnerChoice(null)
                else -> null
            }
            return copy(choice = answer, hubChat = match.chat ?: hubChat)
        }
    }
}

internal class WeChatShareModel(application: Application) : AndroidViewModel(application) {
    private val app = application as TacitApp
    private val _state = MutableStateFlow<WeChatShareState>(WeChatShareState.Loading)
    val state = _state.asStateFlow()
    private var loaded = false

    fun load(uri: Uri?) {
        if (loaded) return
        loaded = true
        viewModelScope.launch {
            val result = try {
                withContext(Dispatchers.IO) { loadShare(uri) }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                WeChatShareState.Failed
            }
            if (result is WeChatShareState.Form && result.matched != null && !result.asksWho) {
                persist(result, result.matched.name)
            } else _state.value = result
        }
    }

    private suspend fun loadShare(uri: Uri?): WeChatShareState {
        val vault = app.vault
        val destination = vault.weChatUploadDestination()
        return readWeChatShare(destination) { pairing ->
            if (uri == null) return@readWeChatShare WeChatShareState.NotChat
            val messages = try {
                runInterruptible { readArchive(uri, ZoneId.systemDefault()) }
            } catch (_: IOException) {
                null
            } catch (_: SecurityException) {
                null
            } catch (_: IllegalArgumentException) {
                null
            } ?: return@readWeChatShare WeChatShareState.NotChat
            val batch = WeChatBatch(messages)
            if (vault.weChatUploadDestination() != pairing) return@readWeChatShare WeChatShareState.Connect
            if (batch.skipped == messages.size) return@readWeChatShare WeChatShareState.OnlyMedia
            vault.previousWeChatImport(batch)?.let { return@readWeChatShare WeChatShareState.Saved(it) }
            val form = WeChatShareState.Form(pairing, batch, vault.weChatMemory())
            if (form.matched != null) return@readWeChatShare form
            app.sync.matchWeChatChat(messages, pairing)?.let(form::withHubMatch) ?: form
        } ?: WeChatShareState.Connect
    }

    private fun readArchive(uri: Uri, zone: ZoneId): List<WeChatMessage>? {
        val file = app.contentResolver.openFileDescriptor(uri, "r") ?: return null
        return ParcelFileDescriptor.AutoCloseInputStream(file).use { input ->
            val seekable = try {
                Os.lseek(file.fileDescriptor, 0, OsConstants.SEEK_SET)
                true
            } catch (error: ErrnoException) {
                if (error.errno != OsConstants.ESPIPE) throw IOException(error)
                false
            }
            if (seekable) WeChatArchive.read(input.channel, zone) else WeChatArchive.readPipe(input, zone)
        }
    }

    fun choose(owner: WeChatOwnerChoice) {
        val form = _state.value as? WeChatShareState.Form ?: return
        _state.value = form.copy(choice = owner)
    }

    fun rename(name: String) {
        val form = _state.value as? WeChatShareState.Form ?: return
        _state.value = form.copy(enteredName = name)
    }

    fun save(chatName: String) {
        val form = _state.value as? WeChatShareState.Form ?: return
        persist(form, chatName)
    }

    private fun persist(form: WeChatShareState.Form, chatName: String) {
        _state.value = WeChatShareState.Saving
        viewModelScope.launch {
            _state.value = try {
                val result = withContext(Dispatchers.IO) {
                    app.vault.importWeChat(form.destination, form.batch, form.choice, chatName)
                }
                result?.let(WeChatShareState::Saved) ?: WeChatShareState.Connect
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                WeChatShareState.Failed
            }
        }
    }
}
