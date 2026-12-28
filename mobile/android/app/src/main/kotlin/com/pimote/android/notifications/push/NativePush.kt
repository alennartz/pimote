package com.pimote.android.notifications.push

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.pimote.android.app.pimoteContainer
import com.pimote.android.notifications.NotificationTray
import com.pimote.android.settings.Settings
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.fold
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

class NativePush(
    private val context: Context,
    private val settings: Settings,
    private val scope: CoroutineScope,
    private val tray: NotificationTray,
) {
    private val records = SavedRegistrations(context)
    internal val distributor = FcmDistributor(context, ::endpointChanged)
    private val subscriptions = PushSubscriptions(records, distributor)
    private val locks = ConcurrentHashMap<String, Mutex>()
    private val refreshes = MutableStateFlow(0)
    private var resumed = false
    private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
    private val statuses = MutableStateFlow<Map<String, String>>(emptyMap())
    val status = statuses.asStateFlow()
    private val androidPermission = MutableStateFlow(permitted())
    val permission = androidPermission.asStateFlow()

    private fun permitted() = NotificationManagerCompat.from(context).areNotificationsEnabled()
    private fun lock(id: String) = locks.computeIfAbsent(id) { Mutex() }
    private fun account(id: String) = settings.servers.value.find { it.id == id }

    private data class Targets(
        val accounts: Map<String, Settings.Config>,
        val permitted: Boolean,
        val generation: Int,
    )

    fun start() {
        scope.launch(Dispatchers.Main) {
            tray.refresh()
            tray.visibleServers.map { it.isNotEmpty() }.distinctUntilChanged().collect { visible ->
                if (visible) {
                    val request = PeriodicWorkRequestBuilder<RecoveryWorker>(15, TimeUnit.MINUTES)
                        .setInitialDelay(15, TimeUnit.MINUTES).setConstraints(network).build()
                    WorkManager.getInstance(context).enqueueUniquePeriodicWork("push:periodic", ExistingPeriodicWorkPolicy.KEEP, request)
                } else if (WorkManager.isInitialized()) {
                    WorkManager.getInstance(context).cancelUniqueWork("push:periodic")
                }
            }
        }
        scope.launch(Dispatchers.IO) {
            settings.loaded.first { it }
            if (settings.loadFailed.value) return@launch
            combine(settings.servers, refreshes) { servers, generation ->
                Targets(servers.associateBy { it.id }, permitted(), generation)
            }.fold<Targets, Targets?>(null) { previous, current ->
                synchronize(previous, current)
                current
            }
        }
    }

    private suspend fun synchronize(previous: Targets?, current: Targets) {
        androidPermission.value = current.permitted
        val known = records.serverIds
        for (id in known + previous?.accounts.orEmpty().keys - current.accounts.keys) {
            remove(id, previous?.accounts?.get(id))
        }
        for ((id, config) in current.accounts) {
            val original = previous?.accounts?.get(id)
            val changed = previous != null && original != config
            if (!current.permitted && previous?.permitted != false && id in known) {
                withContext(Dispatchers.Main) { tray.clear(id) }
            }
            if (!config.notifications) {
                show(id, "Off")
                if (id in known || (original?.notifications == true && changed)) {
                    withContext(Dispatchers.Main) { tray.clear(id) }
                    schedule(id, replace = changed)
                }
            } else if (changed || current.generation != (previous?.generation ?: 0) || id !in known ||
                (previous == null && !records.read(id).nativeSync)
            ) {
                show(id, "Checking subscription…")
                schedule(id, replace = changed)
            } else if (previous == null && records.read(id).activeEndpoint != null) {
                // Starting the process for a delivery alone doesn't need a Pimote socket.
                show(id, "On")
            }
        }
    }

    internal fun resume() {
        tray.refresh()
        if (!resumed || permission.value != permitted()) {
            resumed = true
            refresh()
        } else {
            for (config in settings.servers.value) {
                if (config.notifications && status.value[config.id] != "On") schedule(config.id, replace = false)
            }
            if (tray.visibleServers.value.isNotEmpty()) scheduleRecovery()
        }
    }

    internal fun refreshPermission() {
        val allowed = permitted()
        if (permission.value == allowed) return
        androidPermission.value = allowed
        refresh()
    }

    fun refresh() {
        refreshes.update { it + 1 }
    }

    internal fun receive(instance: String, content: ByteArray) {
        scope.launch(Dispatchers.Main.immediate) {
            settings.loaded.first { it }
            if (settings.loadFailed.value || !permitted()) return@launch
            val id = records.owner(instance) ?: return@launch
            val config = account(id)?.takeIf { it.notifications } ?: return@launch
            val payload = runCatching { JSONObject(content.decodeToString(throwOnInvalidSequence = true)) }
                .getOrNull() ?: return@launch
            if (payload.opt("user") != config.user) return@launch
            tray.receive(config, payload)
            if (payload.opt("type") == "notification_sync" && payload.optJSONObject("state") == null) {
                scheduleRecovery(id)
            }
        }
    }

    private fun endpointChanged(instance: String, endpoint: String?) {
        scope.launch(Dispatchers.IO) {
            val id = records.owner(instance) ?: return@launch
            if (endpoint == null || records.read(id).activeEndpoint != endpoint) {
                schedule(id, replace = true)
            }
        }
    }

    private fun show(id: String, message: String) {
        statuses.update { it + (id to message) }
    }

    private fun schedule(id: String, replace: Boolean) {
        val request = OneTimeWorkRequestBuilder<PushWorker>()
            // Opt-out must still remove local keys while offline.
            .apply { if (account(id)?.notifications == true) setConstraints(network) }
            .setInputData(workDataOf("serverId" to id)).build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            "push:$id", if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP, request,
        )
    }

    private fun scheduleRecovery(id: String? = null) {
        val request = OneTimeWorkRequestBuilder<RecoveryWorker>()
            .setConstraints(network).setInputData(workDataOf("serverId" to id)).build()
        WorkManager.getInstance(context).enqueueUniqueWork("push:recover:$id", ExistingWorkPolicy.REPLACE, request)
    }

    private fun server(config: Settings.Config) =
        PimotePushServer(config, context.pimoteContainer.access.client(config)) { state ->
            withContext(Dispatchers.Main) {
                if (config.notifications && account(config.id) == config) tray.reconcile(config, state)
            }
        }

    internal suspend fun recover(id: String?): Boolean {
        settings.loaded.first { it }
        if (settings.loadFailed.value) return false
        if (!permitted()) return true
        val targets = if (id != null) setOf(id) else withContext(Dispatchers.Main) {
            tray.refresh()
            tray.visibleServers.value
        }
        var success = true
        for (target in targets) {
            val config = account(target)?.takeIf { it.notifications } ?: continue
            try {
                server(config).recover()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                success = false
            }
        }
        return success
    }

    private suspend fun remove(id: String, original: Settings.Config?) {
        withContext(Dispatchers.Main) { tray.clear(id) }
        WorkManager.getInstance(context).cancelUniqueWork("push:$id")
        statuses.update { it - id }
        scope.launch(Dispatchers.IO) {
            val endpoints = lock(id).withLock {
                subscriptions.disable(id, null)
                val pending = records.read(id).endpoints
                records.save(id, Registration())
                pending
            }
            // Credentials must not outlive removal just to retry a remote cleanup.
            if (original == null || endpoints.isEmpty()) return@launch
            val server = PimotePushServer(original, context.pimoteContainer.access.client(original)) {}
            for (endpoint in endpoints) {
                try {
                    server.unregister(endpoint)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // Local keys have already been deleted.
                }
            }
        }
    }

    internal suspend fun update(id: String, retrying: Boolean): Boolean {
        settings.loaded.first { it }
        if (settings.loadFailed.value) return false
        return lock(id).withLock {
            val config = account(id) ?: return@withLock true
            val enabled = config.notifications
            try {
                val server = server(config)
                if (enabled) {
                    subscriptions.enable(id, server) { account(id) == config }
                    if (account(id) == config) show(id, "On")
                } else {
                    subscriptions.disable(id, server)
                }
                true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                if (account(id) == config) {
                    val reason = (error as? PushFailure)?.description ?: "Could not update alerts"
                    show(id, if (retrying) "$reason · will retry" else reason)
                }
                false
            }
        }
    }
}

class RecoveryWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val recovered = applicationContext.pimoteContainer.nativePush.recover(inputData.getString("serverId"))
        return if (recovered || runAttemptCount >= 3) Result.success() else Result.retry()
    }
}

class PushWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val id = inputData.getString("serverId") ?: return@withContext Result.failure()
        val retry = runAttemptCount < 4
        when {
            applicationContext.pimoteContainer.nativePush.update(id, retry) -> Result.success()
            retry -> Result.retry()
            else -> Result.failure()
        }
    }
}
