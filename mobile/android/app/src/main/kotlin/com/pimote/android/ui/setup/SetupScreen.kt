package com.pimote.android.ui.setup

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.pimote.android.R
import com.pimote.android.app.AppContainer
import com.pimote.android.settings.Settings
import com.pimote.android.settings.SettingsError
import com.pimote.android.ui.components.PimoteSnackbarHost
import com.pimote.android.ui.components.PimoteSnackbarVariant
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun ServerPicker(
    app: AppContainer,
    onOpen: (Settings.Config) -> Unit,
    onExit: () -> Unit,
) {
    val settings = app.settings
    val failed by settings.loadFailed.collectAsState()
    val servers by settings.servers.collectAsState()
    val current by settings.current.collectAsState()
    var editorId by rememberSaveable { mutableStateOf<String?>(null) }
    val firstSetup = servers.isEmpty() && !failed
    val editing = servers.find { it.id == editorId }
    val adding = firstSetup || editorId == ""
    val title = when {
        adding -> "Add server"
        editing != null -> "Edit server"
        else -> "Servers"
    }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var saving by remember { mutableStateOf(false) }

    fun change(action: suspend () -> Unit) {
        if (saving) return
        saving = true
        scope.launch {
            try {
                action()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val message = (e as? SettingsError)?.message ?: "Couldn’t update this server. Try again."
                scope.launch { snackbar.showSnackbar(message) }
            } finally {
                saving = false
            }
        }
    }

    fun back() {
        if (saving) return
        if (firstSetup || (!adding && editing == null)) onExit() else editorId = null
    }

    BackHandler { back() }
    Scaffold(
        containerColor = PimoteTheme.colors.sunken,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        topBar = { MenuHeader(title, if (firstSetup) null else ::back, enabled = !saving) },
        snackbarHost = { PimoteSnackbarHost(snackbar, variant = PimoteSnackbarVariant.Error) },
    ) { padding ->
        key(adding, editing?.id) {
            Column(
                modifier = Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(23.dp),
            ) {
                when {
                    failed -> Text("Couldn’t read saved servers. Reopen Pimote and try again.")
                    adding || editing != null -> ServerEditor(
                        saved = editing,
                        busy = saving,
                        blocked = editing != null && editing.id == app.callServerId,
                        onSave = { draft ->
                            change {
                                val saved = withContext(NonCancellable) {
                                    val server = settings.save(draft)
                                    if (editing?.oauth == true && !server.oauth) app.access.clear(server.id)
                                    server
                                }
                                editorId = null
                                if (firstSetup) onOpen(saved)
                            }
                        },
                        onRemove = { id ->
                            change {
                                withContext(NonCancellable) {
                                    settings.remove(id)
                                    app.access.clear(id)
                                }
                                editorId = null
                            }
                        },
                    )
                    else -> MenuGroup {
                        for (server in servers) {
                            val identity = "${server.pimoteOrigin} · ${server.user}"
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.weight(1f)) {
                                    MenuRow(server.label, R.drawable.lu_server, identity,
                                        enabled = !saving && server.pimoteOrigin.startsWith("https://"),
                                        selected = server.id == current?.id) {
                                        change {
                                            if (!settings.select(server.id)) throw SettingsError("Server not available.")
                                            onOpen(server)
                                        }
                                    }
                                }
                                TextButton(
                                    onClick = { editorId = server.id },
                                    enabled = !saving,
                                    modifier = Modifier.semantics { contentDescription = "Edit ${server.label}, $identity" },
                                ) { Text("Edit") }
                            }
                            Rule()
                        }
                        MenuRow("Add server", R.drawable.lu_plus, enabled = !saving) { editorId = "" }
                    }
                }
            }
        }
    }
}
