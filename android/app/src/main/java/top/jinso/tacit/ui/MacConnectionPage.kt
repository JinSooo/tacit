package top.jinso.tacit.ui

import androidx.compose.ui.platform.LocalHapticFeedback

import androidx.compose.ui.hapticfeedback.HapticFeedbackType

import top.jinso.tacit.data.DiagnosticButton
import top.jinso.tacit.data.DiagnosticCategory
import top.jinso.tacit.R
import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContentScope
import androidx.compose.animation.EnterExitState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import top.jinso.tacit.sync.MacStatus
import top.jinso.tacit.sync.PairSettingsCopy
import top.jinso.tacit.sync.SyncError
import top.jinso.tacit.sync.rejectedRecordCategories
import top.jinso.tacit.sync.syncError
import top.jinso.tacit.ui.components.*

internal fun mailboxStatusLabel(paired: Boolean, configured: Boolean, needsRefresh: Boolean): Int = when {
    !paired -> R.string.relay_after_pairing
    needsRefresh -> R.string.relay_status_disabled
    configured -> R.string.relay_status_enabled
    else -> R.string.relay_status_off
}

private val MacStatus.connected: Boolean get() = name != null && !removed

/** One initial read. A bad snapshot is a failed value, so a later change can recover in place. */
internal suspend fun observeConnectionStatus(
    records: Flow<Long>, connection: Flow<Long>, read: suspend () -> MacStatus, accept: (Result<MacStatus>) -> Unit,
) {
    combine(records, connection) { _, _ -> Unit }.collectLatest { accept(readLibraryValue { read() }) }
}

@Composable internal fun AnimatedContentScope.MacConnectionPage(app: TacitApp) {
    val format = uiFormat()
    val reportSync = rememberDiagnosticReport(app, DiagnosticCategory.SYNC)
    val strings = uiStrings()
    val scope = rememberCoroutineScope()
    val activity = LocalActivity.current ?: return
    var status by remember { mutableStateOf<MacStatus?>(null) }
    var address by remember { mutableStateOf<String?>(null) }
    var invite by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var connecting by remember { mutableStateOf(false) }
    var relayWaiting by remember { mutableStateOf(false) }
    var longWait by remember { mutableStateOf(false) }
    var actionJob by remember { mutableStateOf<Job?>(null) }
    var waitingForPairStatus by remember { mutableStateOf(false) }
    var pairingMoment by remember { mutableStateOf<String?>(null) }
    var settingsOffer by remember { mutableStateOf<PairSettingsCopy?>(null) }
    var settingsOfferJob by remember { mutableStateOf<Job?>(null) }
    val pageVisible = rememberMomentPageVisible() && transition.targetState == EnterExitState.Visible
    val canAnimate = pageVisible && feedbackEnabled
    val animatePairing by rememberUpdatedState(canAnimate)
    LaunchedEffect(relayWaiting) {
        if (relayWaiting) { delay(30_000); longWait = true }
    }
    var expanded by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<Pair<String, Boolean>?>(null) }
    var readFailed by remember { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(app, expanded, retry) {
        val vault = readLibraryValue { withContext(Dispatchers.IO) { app.vault } }.getOrElse {
            readFailed = true
            return@LaunchedEffect
        }
        observeConnectionStatus(vault.changes, vault.syncChanges, { app.sync.status(expanded) }) { result ->
            readFailed = result.isFailure
            val next = result.getOrNull() ?: return@observeConnectionStatus
            val previous = status
            val computer = next.name
            if (previous?.connected == true && !next.connected) {
                settingsOfferJob?.cancel()
                settingsOffer = null
            }
            if (waitingForPairStatus && next.connected && computer != null) {
                waitingForPairStatus = false
                if (animatePairing && previous != null && !previous.connected) {
                    pairingMoment = computer
                }
            }
            status = next
        }
    }

    val displayAddress = address ?: status?.manual.orEmpty()
    fun action(pairing: Boolean = false, block: suspend () -> Unit) {
        if (busy) return
        message = null
        busy = true
        connecting = pairing
        actionJob = scope.launch {
            try { block() }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                val problem = syncError(error, pairing)
                message = strings.text(problem.label) to (pairing || !problem.waiting)
            } finally {
                busy = false
                connecting = false
                relayWaiting = false
                longWait = false
            }
        }
    }
    fun pair(value: String) = action(pairing = true) {
        settingsOfferJob?.cancel()
        settingsOffer = null
        invite = value
        waitingForPairStatus = status?.connected == false
        val destination = try {
            app.sync.pair(value, displayAddress) { withContext(Dispatchers.Main) { relayWaiting = true } }
        } catch (error: Exception) {
            waitingForPairStatus = false
            throw error
        }
        invite = ""
        address = null
        settingsOfferJob = scope.launch {
            app.sync.copyableSettings(destination)?.let { settingsOffer = PairSettingsCopy(it) }
        }
    }

    val scanner = rememberLauncherForActivityResult(ScanContract()) { result ->
        result.contents?.let(::pair)
    }
    fun scan() {
        scanner.launch(ScanOptions().setCaptureActivity(InviteScannerActivity::class.java)
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setPrompt(strings.text(R.string.scan_mac_qr)).setBeepEnabled(false).setBarcodeImageEnabled(false))
    }
    var cameraDenied by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(pageVisible) {
        if (pageVisible && activity.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            cameraDenied = false
        }
    }
    val recoverPermission = rememberPermissionRecovery { cameraDenied = true }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            cameraDenied = false
            scan()
        } else if (cameraDenied) {
            recoverPermission(Manifest.permission.CAMERA, strings.text(R.string.camera_ungranted))
        } else cameraDenied = true
    }

    var manualOpen by rememberSaveable { mutableStateOf(false) }
    var tailscaleOpen by rememberSaveable { mutableStateOf(false) }
    var mailboxOpen by rememberSaveable { mutableStateOf(false) }
    var confirmDisconnect by rememberSaveable { mutableStateOf(false) }
    var confirmLeaveDeletes by rememberSaveable { mutableStateOf(false) }
    var methodsOpen by rememberSaveable { mutableStateOf(false) }
    val form: @Composable (MacStatus?, Modifier) -> Unit = { current, modifier ->
        Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            val connected = current?.connected == true
            // Progress and problems belong next to the button that started them.
            val feedback: @Composable (Modifier) -> Unit = { spacing ->
                val problem = message ?: current?.error?.let { strings.text(it.label) to !it.waiting }
                problem?.let { (text, needsAttention) ->
                    Row(spacing, verticalAlignment = Alignment.CenterVertically) {
                        GroupNote(text, Modifier.weight(1f), color = if (needsAttention) tacitColors.attention else tacitColors.muted)
                        if (message == null && current?.error?.let { it != SyncError.RELAY_WAITING } == true) {
                            ReportAction(reportSync)
                        }
                    }
                }
                if (readFailed) {
                    ReadRetryRow(strings.text(R.string.connection_unavailable), {
                        app.recentOperations.record(DiagnosticButton.RETRY)
                        readFailed = false
                        retry++
                    }, spacing)
                }
                if (busy || (current == null && message == null && !readFailed)) {
                    Column(spacing, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (connecting) GroupNote(strings.text(if (longWait) R.string.confirm_mac_online else R.string.connecting_mac))
                        if (relayWaiting) TextAction(strings.text(R.string.cancel), { actionJob?.cancel() })
                        ProgressLine()
                    }
                }
            }
            if (current != null && connected) {
                GroupCard {
                    SettingsRow(strings.text(R.string.last_sync),
                        value = if (current.lastSync == 0L) strings.text(R.string.not_yet_synced) else format.dateAndClock(current.lastSync))
                    if (current.pending > 0) {
                        GroupDivider()
                        SettingsRow(strings.text(R.string.pending_upload), value = strings.quantity(R.plurals.record_count, current.pending, countLabel(current.pending)))
                    }
                    val rejected = current.rejected.values.sum()
                    if (rejected > 0) {
                        GroupDivider()
                        SettingsRow(strings.text(R.string.upload_rejected), value = strings.quantity(R.plurals.record_count, rejected, countLabel(rejected)), problem = true,
                            expanded = expanded, onClick = { expanded = !expanded })
                        val reasons = remember(current.rejected) { rejectedRecordCategories(current.rejected.filterKeys(String::isNotEmpty)) }
                        if (expanded) reasons.forEach { (reason, count) ->
                            GroupDivider()
                            SettingsRow(strings.text(reason), value = strings.quantity(R.plurals.record_count, count, countLabel(count)))
                        }
                    }
                }
            } else if (current != null) {
                if (current.removed) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        GroupNote(strings.text(R.string.mac_removed), Modifier.weight(1f), color = tacitColors.attention)
                        ReportAction(reportSync)
                    }
                } else {
                    GroupNote(strings.text(R.string.connection_hint))
                }
                // Only the action that is ready to use takes the accent color.
                Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        val link = invite.trim()
                        val linkValid = link.startsWith("tacit://pair?d=") && link.length > "tacit://pair?d=".length
                        val linkInvalid = link.isNotEmpty() && !linkValid
                        val startScan = {
                            app.recentOperations.record(DiagnosticButton.DEVICE_PAIR)
                            if (activity.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                                cameraDenied = false
                                scan()
                            } else permission.launch(Manifest.permission.CAMERA)
                        }
                        if (linkValid) TonalButton(strings.text(R.string.connect_scan), startScan, enabled = !busy,
                            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp))
                        else PrimaryButton(strings.text(R.string.connect_scan), startScan, enabled = !busy,
                            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp))
                        if (cameraDenied && !linkValid) Caption(strings.text(R.string.camera_ungranted), color = tacitColors.attention)
                        OutlinedTextField(invite, { invite = it.take(16_400) }, Modifier.fillMaxWidth(),
                            enabled = !busy, label = { Text(strings.text(R.string.invite_link)) }, placeholder = { Text(strings.text(R.string.invite_paste)) },
                            singleLine = true, isError = linkInvalid,
                            supportingText = if (linkInvalid) {{ Text(strings.text(R.string.invite_format_hint)) }} else null,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done,
                                autoCorrectEnabled = false))
                        if (linkValid) PrimaryButton(strings.text(R.string.connect), {
                            app.recentOperations.record(DiagnosticButton.DEVICE_PAIR)
                            pair(link)
                        }, enabled = !busy,
                            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp))
                }
                Column {
                    feedback(Modifier.padding(bottom = 16.dp))
                    GroupNote(strings.text(R.string.pairing_transcript_scope))
                    GroupNote(strings.text(R.string.pairing_previous_computer), Modifier.padding(top = 8.dp))
                }
            }

            // Before pairing the connection options are rarely needed, so they wait behind one line until asked for.
            val showMethods = current != null && (connected || methodsOpen || current.manual.isNotBlank())
            if (current != null && !showMethods) Box(Modifier.padding(horizontal = 4.dp)) {
                DetailLink(strings.text(R.string.sync_methods), expanded = false) { methodsOpen = true }
            }
            if (current != null && showMethods) {
                GroupLabel(strings.text(R.string.sync_methods))
                GroupCard {
                    SettingsRow(strings.text(R.string.mac_address), value = current.manual.ifBlank { strings.text(R.string.automatic) },
                        expanded = manualOpen, onClick = { manualOpen = !manualOpen })
                    if (manualOpen) {
                        Column(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            MacAddressField(displayAddress, { address = it }, busy)
                            if (connected && displayAddress != current.manual) {
                                TonalButton(strings.text(R.string.save_address), { action { app.sync.updateManual(displayAddress); address = null } }, enabled = !busy)
                            }
                        }
                    }
                    GroupDivider()
                    SettingsRow(strings.text(R.string.tailscale_connect), expanded = tailscaleOpen, onClick = { tailscaleOpen = !tailscaleOpen })
                    Reveal(tailscaleOpen) {
                        Column(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Caption(strings.text(R.string.tailscale_setup))
                            Caption(strings.text(R.string.mac_address_tailscale_hint))
                        }
                    }
                    GroupDivider()
                    val relayState = mailboxStatusLabel(connected, current.relayConfigured, current.relayDisabled)
                    SettingsRow(strings.text(R.string.relay_mailbox), value = strings.text(relayState), expanded = mailboxOpen,
                        onClick = { mailboxOpen = !mailboxOpen })
                    Reveal(mailboxOpen) {
                        Caption(strings.text(R.string.relay_computer_hint), Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp))
                    }
                }
                if (connected && current.relayDisabled) Row(verticalAlignment = Alignment.CenterVertically) {
                    GroupNote(strings.text(R.string.relay_disabled), Modifier.weight(1f))
                    ReportAction(reportSync)
                }
            }

            if (current == null || connected) feedback(Modifier)
            if (connected) {
                Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.End) {
                    TextAction(strings.text(R.string.disconnect), { confirmDisconnect = true }, enabled = !busy, color = tacitColors.attention)
                }
                if (confirmDisconnect) TacitDialog(
                    onDismissRequest = { confirmDisconnect = false },
                    title = { Text(strings.text(R.string.disconnect_title)) },
                    text = { Text(strings.text(R.string.disconnect_message)) },
                    confirmButton = {
                        TextAction(strings.text(R.string.disconnect_confirm), {
                            app.recentOperations.record(DiagnosticButton.DEVICE_DISCONNECT)
                            confirmDisconnect = false
                            action {
                                if (app.sync.disconnect()) { address = null; expanded = false }
                                else confirmLeaveDeletes = true
                            }
                        }, enabled = !busy, color = tacitColors.attention)
                    },
                    dismissButton = { TextAction(strings.text(R.string.cancel), { confirmDisconnect = false }) },
                )
                if (confirmLeaveDeletes) TacitDialog(
                    onDismissRequest = { confirmLeaveDeletes = false },
                    title = { Text(strings.text(R.string.disconnect_deletes_title)) },
                    text = { Text(strings.text(R.string.disconnect_deletes_message)) },
                    confirmButton = {
                        TextAction(strings.text(R.string.disconnect_deletes_confirm), {
                            confirmLeaveDeletes = false
                            action { app.sync.disconnect(leaveDeletes = true); address = null; expanded = false }
                        }, enabled = !busy, color = tacitColors.attention)
                    },
                    dismissButton = { TextAction(strings.text(R.string.cancel), { confirmLeaveDeletes = false }) },
                )
            }
            // 被 Mac 移除后不想再连回去时，能清掉旧连接回到手机单独用，不然首页一直挂着提示。
            if (current?.removed == true) {
                Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.End) {
                    TextAction(strings.text(R.string.delete_old_connection), { confirmDisconnect = true }, enabled = !busy, color = tacitColors.attention)
                }
                if (confirmDisconnect) TacitDialog(
                    onDismissRequest = { confirmDisconnect = false },
                    title = { Text(strings.text(R.string.delete_old_connection_title)) },
                    text = { Text(strings.text(R.string.delete_old_connection_message)) },
                    confirmButton = {
                        TextAction(strings.text(R.string.delete), {
                            app.recentOperations.record(DiagnosticButton.DEVICE_DISCONNECT)
                            confirmDisconnect = false
                            action { app.sync.disconnect(); address = null; expanded = false }
                        }, enabled = !busy, color = tacitColors.attention)
                    },
                    dismissButton = { TextAction(strings.text(R.string.cancel), { confirmDisconnect = false }) },
                )
            }
        }
    }

    val moment = pairingMoment
    val offer = settingsOffer
    if (offer?.pending == true && status?.connected == true && moment == null && !waitingForPairStatus && !busy && pageVisible) {
        fun decide(use: Boolean) {
            settingsOffer = null
            val settings = offer.decide(use) ?: return
            action {
                if (!app.sync.applyCopiedSettings(settings)) {
                    message = strings.text(R.string.save_failed) to true
                }
            }
        }
        PairingCopySettingsDialog(onDismiss = { decide(false) }, onAccept = { decide(true) })
    }
    val elapsed = remember(moment) { Animatable(0f) }
    val haptic = LocalHapticFeedback.current
    val showingMoment = moment != null && canAnimate && status?.connected == true && status?.name == moment
    LaunchedEffect(moment, showingMoment) {
        if (moment == null) return@LaunchedEffect
        if (showingMoment) {
            // One firm tick as "连上了" is written: the end of a task done on two devices at once.
            haptic.performHapticFeedback(HapticFeedbackType.Confirm)
            val written = Motion.PAIR_NAME_DELAY_MS + Motion.PAIR_TEXT_MS
            elapsed.animateTo(written.toFloat(), tween(written, easing = LinearEasing))
            // Hold the finished paper without requesting frames while nothing is changing.
            delay((Motion.PAIR_SUCCESS_OUT_DELAY_MS - written).toLong())
            elapsed.snapTo(Motion.PAIR_SUCCESS_OUT_DELAY_MS.toFloat())
            val end = Motion.PAIR_CONNECTED_DELAY_MS + Motion.PAIR_CONNECTED_MS
            elapsed.animateTo(end.toFloat(), tween(end - Motion.PAIR_SUCCESS_OUT_DELAY_MS, easing = LinearEasing))
        }
        pairingMoment = null
    }
    if (showingMoment) {
        val showConnected by remember(elapsed) { derivedStateOf { elapsed.value >= Motion.PAIR_CONNECTED_DELAY_MS } }
        // Settings hosts this page in a scroll column. Center in its visible viewport, even if the form is taller.
        var viewportHeight by remember { mutableStateOf(0.dp) }
        val density = LocalDensity.current
        Box(Modifier.fillMaxWidth().heightIn(min = viewportHeight).onGloballyPositioned { coordinates ->
            coordinates.parentLayoutCoordinates?.boundsInRoot()?.height?.let {
                viewportHeight = with(density) { it.toDp() }
            }
        }) {
            // Drop the invitation form immediately. An outgoing scan button must not accept another tap.
            if (showConnected) form(status, Modifier.graphicsLayer {
                alpha = Motion.MomentEase.at(elapsed.value, Motion.PAIR_CONNECTED_DELAY_MS, Motion.PAIR_CONNECTED_MS)
            })
            Box(Modifier.fillMaxWidth().height(viewportHeight).graphicsLayer {
                val enter = Motion.MomentEase.at(elapsed.value, Motion.PAIR_SUCCESS_IN_DELAY_MS, Motion.PAIR_SUCCESS_IN_MS)
                val exit = Motion.MomentEase.at(elapsed.value, Motion.PAIR_SUCCESS_OUT_DELAY_MS, Motion.PAIR_SUCCESS_OUT_MS)
                alpha = enter * (1f - exit)
            }, contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    PairingEnso(tacitColors.ink) { elapsed.value }
                    Spacer(Modifier.height(16.dp))
                    Text(strings.text(R.string.pair_connected), Modifier.pairText(elapsed, Motion.PAIR_TITLE_DELAY_MS),
                        color = tacitColors.ink, style = MaterialTheme.typography.titleMedium,
                        fontFamily = FontFamily.SansSerif, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(8.dp))
                    Caption(moment, Modifier.pairText(elapsed, Motion.PAIR_NAME_DELAY_MS))
                }
            }
        }
    } else {
        form(status, Modifier)
    }
}

private fun Modifier.pairText(
    elapsed: Animatable<Float, androidx.compose.animation.core.AnimationVector1D>, delayMs: Int,
) = graphicsLayer {
    val progress = Motion.MomentEase.at(elapsed.value, delayMs, Motion.PAIR_TEXT_MS)
    alpha = progress
    translationY = 4.dp.toPx() * (1f - progress)
}

@Composable
private fun MacAddressField(address: String, update: (String) -> Unit, busy: Boolean) {
    val strings = uiStrings()
    OutlinedTextField(address, { update(it.take(512)) }, Modifier.fillMaxWidth(),
        enabled = !busy, label = { Text(strings.text(R.string.mac_address)) }, placeholder = { Text(strings.text(R.string.address_empty_hint)) }, singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
}
