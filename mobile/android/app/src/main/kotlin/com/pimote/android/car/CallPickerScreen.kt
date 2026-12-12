package com.pimote.android.car

import androidx.car.app.CarContext
import androidx.car.app.CarToast
import androidx.car.app.Screen
import androidx.car.app.constraints.ConstraintManager
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.MessageTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.lifecycle.lifecycleScope
import com.pimote.android.app.pimoteContainer
import com.pimote.android.net.WsState
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.ProjectMeta
import com.pimote.android.session.SessionMeta
import com.pimote.android.session.newCallRows
import com.pimote.android.session.openSessionRows
import com.pimote.android.settings.Settings
import com.pimote.android.shortcuts.CallByPimoteUri
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

class CallPickerScreen(
    carContext: CarContext,
    private val newCall: Boolean = false,
) : Screen(carContext) {
    private val container = carContext.pimoteContainer
    private val title = if (newCall) "New call" else "Open sessions"
    private val header = if (newCall) Action.BACK else Action.APP_ICON

    private sealed interface ScreenSnapshot {
        data class Unavailable(val message: String) : ScreenSnapshot
        data object Loading : ScreenSnapshot
        data class NewCallList(val projects: List<ProjectMeta>) : ScreenSnapshot
        data class OpenSessionsList(
            val openSessions: List<SessionMeta>,
            val selectedSessionId: String?,
            val managerRoot: String?,
            val personaPaths: Set<String>,
        ) : ScreenSnapshot
    }

    init {
        lifecycleScope.launch {
            combine(
                container.sessionRepository.directory,
                container.wsClient.state,
                container.settings.current,
                ::screenSnapshot,
            ).distinctUntilChanged().collect { invalidate() }
        }
    }

    private fun unavailableMessage(
        directory: CallDirectory,
        connection: WsState,
        settings: Settings.Config?,
    ): String? = when {
        settings == null -> "Set the Pimote server address on your phone"
        connection is WsState.Failed -> "Can't connect to Pimote. Check Settings on your phone."
        connection != WsState.Connected -> "Connecting to Pimote…"
        directory.voiceSupported == false -> "Voice calls are not enabled on this server"
        else -> null
    }

    private fun screenSnapshot(
        directory: CallDirectory,
        connection: WsState,
        settings: Settings.Config?,
    ): ScreenSnapshot {
        val unavailable = unavailableMessage(directory, connection, settings)
        if (unavailable != null) return ScreenSnapshot.Unavailable(unavailable)
        if (if (newCall) !directory.foldersLoaded else !directory.profileLoaded) {
            return ScreenSnapshot.Loading
        }
        return if (newCall) {
            ScreenSnapshot.NewCallList(directory.projects)
        } else {
            ScreenSnapshot.OpenSessionsList(
                openSessions = directory.openSessions,
                selectedSessionId = directory.selectedSessionId,
                managerRoot = directory.managerRoot,
                personaPaths = directory.projects.asSequence()
                    .filter { it.personaName != null }
                    .map { it.folderPath }
                    .toSet(),
            )
        }
    }

    override fun onGetTemplate(): Template {
        val directory = container.sessionRepository.directory.value
        val connection = container.wsClient.state.value
        val unavailable = unavailableMessage(directory, connection, container.settings.current.value)
        if (unavailable != null) {
            return MessageTemplate.Builder(unavailable).setTitle(title).setHeaderAction(header).build()
        }

        val template = ListTemplate.Builder().setTitle(title).setHeaderAction(header)
        if (!newCall) {
            template.setActionStrip(ActionStrip.Builder().addAction(
                Action.Builder().setTitle("New call").setOnClickListener {
                    screenManager.push(CallPickerScreen(carContext, newCall = true))
                }.build(),
            ).build())
        }
        if (if (newCall) !directory.foldersLoaded else !directory.profileLoaded) {
            return template.setLoading(true).build()
        }

        val limit = carContext.getCarService(ConstraintManager::class.java)
            .getContentLimit(ConstraintManager.CONTENT_LIMIT_TYPE_LIST)
        val now = System.currentTimeMillis()
        val rows = if (newCall) directory.newCallRows(now, limit) else directory.openSessionRows(now, limit)
        val items = ItemList.Builder().setNoItemsMessage(if (newCall) "No folders" else "No open sessions")
        for (row in rows) {
            items.addItem(Row.Builder().setTitle(row.title).addText(row.subtitle)
                .setOnClickListener { placeCall(row.dialUri) }.build())
        }
        return template.setSingleList(items.build()).build()
    }

    private fun placeCall(dialUri: String) {
        if (container.wsClient.state.value != WsState.Connected) {
            CarToast.makeText(carContext, "Not connected to Pimote", CarToast.LENGTH_SHORT).show()
            return
        }
        if (!CallByPimoteUri.placeCall(carContext, dialUri, container.telecomFacade)) {
            CarToast.makeText(carContext, "Couldn't place call", CarToast.LENGTH_SHORT).show()
        }
    }
}
