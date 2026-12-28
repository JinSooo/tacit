package top.jinso.tacit.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.produceState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** A missing setting is a successful null. A failed read must never turn into a writable default. */
internal inline fun <T> readLibraryValue(read: () -> T): Result<T> = try {
    Result.success(read())
} catch (cancelled: CancellationException) {
    throw cancelled
} catch (error: Exception) {
    Result.failure(error)
}

@Composable
internal fun <T> rememberLibraryRead(vararg keys: Any?, read: () -> T) =
    produceState<Result<T>?>(null, *keys) {
        value = withContext(Dispatchers.IO) { readLibraryValue(read) }
    }
