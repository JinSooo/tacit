package top.jinso.tacit.ui

import androidx.compose.runtime.Composable
import top.jinso.tacit.R
import top.jinso.tacit.sync.MacStatus
import top.jinso.tacit.ui.components.*

@Composable
internal fun ComputerBackupSummary(computer: MacStatus) {
    val strings = uiStrings()
    val format = uiFormat()
    val report = computer.computerBackup
    val time = report?.last?.let { format.dateAndClock(it, format.inAnotherYear(it)) }
    val description = when {
        report == null -> strings.text(R.string.cloud_desktop_unknown)
        report.target == "off" -> strings.text(R.string.cloud_desktop_off)
        report.problem -> strings.text(R.string.cloud_desktop_error)
        time == null -> strings.text(R.string.cloud_desktop_empty)
        report.target == "drive" -> strings.text(R.string.cloud_desktop_drive, time)
        report.target == "folder" -> strings.text(R.string.cloud_desktop_folder, time)
        else -> strings.text(R.string.cloud_desktop_cloud, time)
    }
    SettingsSection {
        GroupLabel(strings.text(R.string.cloud_desktop_title, computer.name.orEmpty()))
        GroupCard {
            SettingsRow(description, status = report?.let {
                strings.text(R.string.cloud_desktop_checked, format.dateAndClock(it.observed, format.inAnotherYear(it.observed)))
            }, problem = report?.problem == true)
        }
        val count = report?.records
        if (count != null && !report.problem) {
            GroupNote(if (count == 0L) strings.text(R.string.cloud_desktop_zero)
                else strings.quantity(R.plurals.cloud_desktop_texts, count.coerceAtMost(Int.MAX_VALUE.toLong()).toInt(), count))
        }
        GroupNote(strings.text(R.string.cloud_desktop_audio))
    }
}
