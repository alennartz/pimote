package com.pimote.android.settings

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.File
import java.util.Base64
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir

class SettingsTest {
    @TempDir lateinit var directory: File

    private suspend fun launchApp(legacy: Boolean = false, test: suspend (Settings, suspend () -> Collection<Any>) -> Unit) {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val file = directory.resolve("settings.preferences_pb")
        val store = PreferenceDataStoreFactory.create(scope = scope) { file }
        try {
            if (legacy) store.edit {
                it[stringPreferencesKey("pimote_origin")] = "https://WORK.example:443/"
                it[stringPreferencesKey("pimote_user")] = "  dev  "
                it[stringPreferencesKey("access_client_id")] = "work.access"
                it[stringPreferencesKey("access_client_secret_blob_b64")] = sealedToken("work-token")
            }
            val settings = SettingsImpl(store, scope, seal = { it.reversedArray() }, open = { it.reversedArray() })
            settings.loaded.first { it }
            assertFalse(settings.loadFailed.value)
            test(settings) { store.data.first().asMap().values }
        } finally {
            scope.coroutineContext[Job]!!.cancelAndJoin()
        }
    }

    private fun sealedToken(secret: String) = Base64.getEncoder().encodeToString(secret.encodeToByteArray().reversedArray())

    @Test fun `Calls upgrade and two restarts preserve credentials and independent defaults`() = runBlocking {
        val savedIds = mutableListOf<String>()
        launchApp(legacy = true) { app, disk ->
            val work = app.servers.value.single()
            savedIds += work.id
            assertEquals(work, app.current.value)
            assertEquals(work, app.driving.value)
            assertEquals("https://work.example", work.pimoteOrigin)
            assertEquals("dev", work.user)
            assertEquals("work-token", work.accessClientSecret)
            assertFalse(work.notifications)
            val home = app.save(Settings.Config("https://home.example", "home.access", "home-token", user = "dev"))
            savedIds += home.id
            assertNotEquals(work.id, home.id)
            assertTrue(app.select(home.id))
            app.setNotifications(work.id, true)
            assertFalse(disk().contains("home-token"))
            assertTrue(disk().contains(sealedToken("home-token")))
        }
        repeat(2) {
            launchApp { app, _ ->
                assertEquals(2, app.servers.value.size)
                val phone = checkNotNull(app.current.value)
                val drive = checkNotNull(app.driving.value)
                assertEquals(savedIds, listOf(drive.id, phone.id))
                assertEquals("home-token", phone.accessClientSecret)
                assertEquals("work-token", drive.accessClientSecret)
                assertFalse(phone.notifications)
                assertTrue(drive.notifications)
            }
        }
    }

    @Test fun `switching profiles keeps call pinned and removal invalidates stale actions`() = runBlocking {
        launchApp { app, disk ->
            val original = Settings.Config("https://work.example", "work.access", "work-token", user = "dev")
            val work = app.save(original)
            val other = app.save(Settings.Config(work.pimoteOrigin, user = "review"))
            assertEquals(work, app.pin(work.id))
            assertTrue(app.select(other.id))
            assertNull(app.current.value?.accessClientSecret)
            assertNull(app.pin(other.id))
            app.unpin(other.id)
            rejected { app.remove(work.id) }
            rejected { app.save(work.copy(accessClientSecret = "changed")) }
            app.unpin(work.id)
            app.remove(work.id)
            assertFalse(disk().contains(sealedToken("work-token")))
            assertNull(app.driving.value)
            assertEquals(other, app.current.value)
            val replacement = app.save(original)
            assertNotEquals(work.id, replacement.id)
            assertFalse(app.select(work.id))
            assertNull(app.pin(work.id))
            rejected { app.setNotifications(work.id, true) }
            rejected { app.save(work) }
            app.selectDriving(replacement.id)
            assertEquals(other, app.current.value)
            assertEquals(replacement, app.driving.value)
        }
    }

    @Test fun `saving refuses ambiguous or untrusted destinations without rebinding a saved token`() = runBlocking {
        launchApp { app, _ ->
            val saved = app.save(Settings.Config("https://work.example/", "work.access", "work-token", user = " "))
            for (bad in listOf("http://work.example", "https://name@work.example", "https://work.example/path",
                "https://work.example?token", "https://work.example#fragment", "https://work.example/../")) {
                rejected { app.save(Settings.Config(bad)) }
                rejected { app.save(saved.copy(signalingOrigin = bad)) }
            }
            rejected { app.save(Settings.Config("https://WORK.example:443/", user = " default ")) }
            rejected { app.save(saved.copy(pimoteOrigin = "https://other.example")) }
            rejected { app.save(saved.copy(user = "other")) }
            assertEquals(saved, app.servers.value.single())
        }
    }

    private suspend fun rejected(action: suspend () -> Unit) {
        assertTrue(runCatching { action() }.exceptionOrNull() is SettingsError)
    }
}
