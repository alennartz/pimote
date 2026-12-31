package com.pimote.android.car

import android.Manifest
import android.app.Application
import android.content.Intent
import android.content.pm.PackageManager
import androidx.car.app.AppInfo
import androidx.car.app.CarAppService
import androidx.car.app.OnDoneCallback
import androidx.car.app.model.Row
import androidx.car.app.serialization.Bundleable
import androidx.car.app.testing.ScreenController
import androidx.car.app.testing.SessionController
import androidx.car.app.testing.TestScreenManager
import androidx.car.app.model.SearchTemplate
import com.pimote.android.app.PimoteApp
import androidx.car.app.testing.TestCarContext
import androidx.lifecycle.Lifecycle
import com.pimote.android.call.CallState
import com.pimote.android.net.WsState
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.WorkspaceMeta
import com.pimote.android.protocol.RotationRow
import com.pimote.android.protocol.RotationSnapshot
import com.pimote.android.conversation.ConversationMeta
import kotlinx.serialization.json.JsonObject
import com.pimote.android.telephony.PhoneAccountRules
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class CarLaunchTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val context by lazy { TestCarContext.createCarContext(app) }
    private val ready = CarStatus(
        account = "driver", loaded = true, connection = WsState.Connected,
        rotation = RotationSnapshot(listOf(RotationRow("id", "/repos/mobile", "waiting"))),
        directory = CallDirectory(
            workspaces = listOf(WorkspaceMeta("/repos/mobile", "mobile")),
            openConversations = listOf(ConversationMeta("id", "/repos/mobile", "mobile", "Wake word", false)),
            selectedConversationId = "id", profileLoaded = true, voiceSupported = true, workspacesLoaded = true,
        ),
    )
    private val calls = object : CarCalls {
        override val status = MutableStateFlow(CarStatus())
        var permission: String? = null
        val placed = mutableListOf<String>()
        var retried = false
        override fun missingPermission() = permission
        override suspend fun dial(account: String, target: CarTarget, confirmed: Boolean): Boolean = placed.add(target.uri)
        override fun retry() { retried = true }
        override fun mute(status: CarStatus, muted: Boolean) { this.status.value = status.copy(muted = muted) }
        override fun end(status: CarStatus) { this.status.value = ready }
    }
    private val callback = object : OnDoneCallback {
        override fun onSuccess(response: Bundleable?) = Unit
        override fun onFailure(failureResponse: Bundleable) = error("Host callback failed: $failureResponse")
    }

    @Test
    fun `the host discovers a calling app and negotiates the car API from the packaged application`() {
        val info = AppInfo.create(app)
        assertTrue(info.minCarAppApiLevel <= info.latestCarAppApiLevel)
        val lookup = Intent(CarAppService.SERVICE_INTERFACE).addCategory(CarAppService.CATEGORY_CALLING_APP)
        val service = app.packageManager.queryIntentServices(lookup, 0).single().serviceInfo
        assertEquals(PimoteCarAppService::class.java.name, service.name)
        assertTrue(service.exported)
    }

    @Test
    @Config(application = PimoteApp::class)
    fun `the production service can start a projected session without launching a phone activity`() {
        val service = org.robolectric.Robolectric.buildService(PimoteCarAppService::class.java).create().get()
        val session = service.onCreateSession()
        val host = SessionController(session, context, Intent(Intent.ACTION_MAIN))
        host.moveToState(Lifecycle.State.RESUMED)
        val home = context.getCarService(TestScreenManager::class.java).top
        assertTrue(home.onGetTemplate() is SearchTemplate)
        session.onNewIntent(Intent(Intent.ACTION_MAIN))
        assertTrue(context.startCarAppIntents.isEmpty())
        assertEquals(CallState.Idle, (app as PimoteApp).container.callController.state.value)
        host.moveToState(Lifecycle.State.DESTROYED)
    }

    @Test
    fun `the packaged app does not request contact or sync settings permissions`() {
        val requested = app.packageManager.getPackageInfo(app.packageName, PackageManager.GET_PERMISSIONS).requestedPermissions.orEmpty()
        val contacts = setOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS, Manifest.permission.WRITE_SYNC_SETTINGS)
        assertTrue(contacts.intersect(requested.toSet()).isEmpty())
    }

    private fun launch(): CallPickerScreen = CallPickerScreen(context, calls).also {
        ScreenController(it).moveToState(Lifecycle.State.RESUMED)
    }

    private fun SearchTemplate.destination(name: String) = itemList!!.items.filterIsInstance<Row>()
        .single { it.title.toString() == name }

    @Test
    fun `the first row and spoken interpreter command work without a directory or queue`() {
        calls.status.value = ready.copy(directory = CallDirectory(voiceSupported = true), rotation = null)
        val screen = launch()
        val home = screen.onGetTemplate()
        val primary = home.itemList!!.items.first() as Row
        assertEquals("Call Voice Interpreter", primary.title.toString())
        primary.onClickDelegate!!.sendClick(callback)
        assertEquals(listOf(PhoneAccountRules.INTERPRETER_URI), calls.placed)
        calls.status.value = ready.copy(rotation = null, rotationFailed = true)
        val speech = screen.onGetTemplate().searchCallbackDelegate
        speech.sendSearchTextChanged("Call Voice Interpreter", callback)
        assertEquals(1, calls.placed.size)
        speech.sendSearchSubmitted("Call Voice Interpreter", callback)
        assertEquals(List(2) { PhoneAccountRules.INTERPRETER_URI }, calls.placed)
        calls.status.value = ready.copy(account = "other")
        primary.onClickDelegate!!.sendClick(callback)
        assertEquals(2, calls.placed.size)
    }

    @Test
    fun `cold launch accepts a spoken new conversation only on submission and ignores a stale row after disconnect`() {
        val screen = launch()
        assertTrue(screen.onGetTemplate().isLoading)
        calls.status.value = ready
        val home = screen.onGetTemplate()
        val resume = home.destination("Wake word")
        val search = home.searchCallbackDelegate
        search.sendSearchTextChanged("new in mobile", callback)
        assertTrue(calls.placed.isEmpty())
        search.sendSearchSubmitted("new in mobile", callback)
        assertEquals(listOf("pimote:${PhoneAccountRules.workspaceHandleId("/repos/mobile")}"), calls.placed)
        calls.status.value = ready.copy(connection = WsState.Failed("offline"))
        resume.onClickDelegate!!.sendClick(callback)
        assertEquals(1, calls.placed.size)
        screen.onGetTemplate().actionStrip!!.actions.single().onClickDelegate!!.sendClick(callback)
        assertTrue(calls.retried)
    }

    @Test
    fun `home follows rotation and a stale tap cannot call a conversation that left the queue`() {
        val path = "/repos/mobile"
        val conversation = ready.directory.openConversations.single()
        calls.status.value = ready.copy(
            directory = ready.directory.copy(openConversations = listOf(conversation,
                conversation.copy(conversationId = "next", name = "Audio route"),
                conversation.copy(conversationId = "text", name = "Text only", features = emptyList()),
                conversation.copy(conversationId = "later", name = "Later"),
                conversation.copy(conversationId = "busy", name = "Busy"))),
            rotation = RotationSnapshot(listOf(
                RotationRow("busy", path, "working"),
                RotationRow("later", path, "waiting", JsonObject(emptyMap())),
                RotationRow("text", path, "waiting"),
                RotationRow("next", path, "waiting"),
                RotationRow("id", path, "done"),
            )),
        )
        val screen = launch()
        val rows = screen.onGetTemplate().itemList!!.items.map { it as Row }
        assertEquals(listOf("Call Voice Interpreter", "Audio route", "Wake word"), rows.map { it.title.toString() })
        calls.status.value = calls.status.value.copy(rotation = RotationSnapshot(emptyList()))
        assertEquals("Call Voice Interpreter", (screen.onGetTemplate().itemList!!.items.single() as Row).title.toString())
        rows.single { it.title.toString() == "Audio route" }.onClickDelegate!!.sendClick(callback)
        assertTrue(calls.placed.isEmpty())
        calls.status.value = ready
        val next = screen.onGetTemplate().destination("Wake word")
        next.onClickDelegate!!.sendClick(callback)
        assertEquals(listOf("pimote:conversation:id"), calls.placed)
    }

    @Test
    fun `a busy conversation needs confirmation and a projected call replaces destinations with controls`() {
        calls.status.value = ready.copy(directory = ready.directory.copy(
            openConversations = ready.directory.openConversations.map { it.copy(liveStatus = "working") },
        ))
        val screen = launch()
        screen.onSearchSubmitted("resume")
        assertTrue(calls.placed.isEmpty())
        screen.onSearchSubmitted("interrupt")
        assertEquals(listOf("pimote:conversation:id"), calls.placed)
        calls.status.value = ready.copy(call = CallState.Active("id"))
        val voice = screen.onGetTemplate()
        (voice.itemList!!.items.last() as Row).onClickDelegate!!.sendClick(callback)
        assertTrue(calls.status.value.muted)
        voice.actionStrip!!.actions.single().onClickDelegate!!.sendClick(callback)
        assertFalse(calls.status.value.inCall)
    }

    @Test
    fun `after a phone profile switch old host callbacks cannot dial identical names or IDs`() {
        calls.status.value = ready
        val screen = launch()
        val old = screen.onGetTemplate()
        val oldRow = old.destination("Wake word")
        calls.status.value = ready.copy(account = "second")
        old.searchCallbackDelegate.sendSearchSubmitted("resume", callback)
        oldRow.onClickDelegate!!.sendClick(callback)
        assertTrue(calls.placed.isEmpty())
        screen.onGetTemplate().searchCallbackDelegate.sendSearchSubmitted("resume", callback)
        assertEquals(listOf("pimote:conversation:id"), calls.placed)
    }

    @Test
    fun `signing out blocks stale projected destinations and directs the user to the phone`() {
        calls.status.value = ready
        val screen = launch()
        val row = screen.onGetTemplate().destination("Wake word")
        calls.status.value = ready.copy(signInRequired = true)
        row.onClickDelegate!!.sendClick(callback)
        assertTrue(calls.placed.isEmpty())
        val notice = screen.onGetTemplate().itemList!!.items.single() as Row
        assertEquals("Sign in to Pimote", notice.title.toString())
    }

    @Test
    fun `no permissions and server voice disabled both block dialing`() {
        calls.status.value = ready
        calls.permission = "Microphone"
        val screen = launch()
        screen.onSearchSubmitted("resume")
        calls.permission = null
        calls.status.value = ready.copy(directory = ready.directory.copy(voiceSupported = false))
        screen.onSearchSubmitted("resume")
        assertTrue(calls.placed.isEmpty())
    }
}
