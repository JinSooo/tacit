package top.jinso.tacit.audio

import android.content.Context
import androidx.work.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import top.jinso.tacit.TacitApp
import java.util.concurrent.TimeUnit

class AudioMaintenanceWorker(context:Context,params:WorkerParameters):CoroutineWorker(context,params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        runCatching { (applicationContext as TacitApp).vault.withOperationJournal { } }
        runCatching { (applicationContext as TacitApp).vault.pruneRecentOperations() }
        try {
            AudioController(applicationContext).prune().get()
            Result.success()
        } catch (_: Exception) {
            Result.retry()
        }
    }
    companion object {
        fun schedule(context:Context) {
            val work=WorkManager.getInstance(context)
            work.enqueueUniquePeriodicWork("tacit-audio-retention",ExistingPeriodicWorkPolicy.KEEP,PeriodicWorkRequestBuilder<AudioMaintenanceWorker>(1,TimeUnit.DAYS).build())
            work.enqueueUniquePeriodicWork("tacit-pcm-pack", ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<AudioPackingWorker>(1, TimeUnit.DAYS)
                    .setConstraints(Constraints.Builder().setRequiresCharging(true).build())
                    // A large library spans multiple six-minute slices. Do not
                    // exponentially back off after every successful slice.
                    .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS)
                    .setInitialDelay(2, TimeUnit.MINUTES).build())
            work.enqueueUniquePeriodicWork("tacit-offline-storage", ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<OfflineStorageWorker>(1, TimeUnit.DAYS)
                    .setConstraints(Constraints.Builder().setRequiresBatteryNotLow(true).setRequiresStorageNotLow(true).build())
                    .setInitialDelay(30, TimeUnit.SECONDS)
                    .setBackoffCriteria(BackoffPolicy.LINEAR, 1, TimeUnit.MINUTES).build())
            scheduleTagging(context)
        }

        internal fun scheduleTagging(context: Context) {
            WorkManager.getInstance(context).enqueueUniqueWork("tacit-audio-tagging",ExistingWorkPolicy.KEEP,OneTimeWorkRequestBuilder<MusicModelWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL,30,TimeUnit.MINUTES).build())
        }
    }
}

/** Installs that predate the music detector fetch its two fixed files once; the check itself is a file stat. */
class MusicModelWorker(context:Context,params:WorkerParameters):CoroutineWorker(context,params) {
    override suspend fun doWork():Result=withContext(Dispatchers.IO){
        val models=SpeechModels(applicationContext)
        if(!models.taggingMissing()) return@withContext Result.success()
        try{models.supplementTagging();Result.success()}catch(_:Exception){if(runAttemptCount<5)Result.retry() else Result.failure()}
    }
}
