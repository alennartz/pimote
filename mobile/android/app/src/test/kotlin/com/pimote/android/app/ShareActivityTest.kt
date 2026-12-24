package com.pimote.android.app

import android.app.Application
import android.content.ClipData
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.browser.customtabs.CustomTabsSession
import androidx.browser.trusted.TrustedWebActivityIntentBuilder
import androidx.browser.trusted.sharing.ShareData
import androidx.browser.trusted.sharing.ShareTarget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class ShareActivityTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val photo = Uri.parse("content://photos/screenshot.png")
    private val document = Uri.parse("content://files/report.pdf")

    @Test
    fun `the Android sharesheet discovers Pimote for a photo or mixed files`() {
        val single = Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, photo)
        val multiple = Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(photo, document))
        for (intent in listOf(single, multiple)) {
            intent.setPackage(app.packageName)
            val target = app.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)!!.activityInfo
            assertEquals(ShareActivity::class.java.name, target.name)
            assertTrue(target.exported)
        }
        assertEquals(listOf(photo), single.sharedUris())
        assertEquals(listOf(photo, document), multiple.sharedUris())
    }

    @Test
    fun `files shared through clip data become a multipart share on the selected origin`() {
        val share = Intent(Intent.ACTION_SEND_MULTIPLE).apply {
            clipData = ClipData.newRawUri("files", photo).also { it.addItem(ClipData.Item(document)) }
        }
        val origin = Uri.parse("https://pimote.example:8443")
        val session = CustomTabsSession.createMockSessionForTesting(ComponentName("browser", "Service"))
        val launch = TrustedWebActivityIntentBuilder(origin).shareFiles(origin, share.sharedUris()).build(session).intent
        val target = ShareTarget.fromBundle(launch.getBundleExtra(TrustedWebActivityIntentBuilder.EXTRA_SHARE_TARGET)!!)!!
        val data = ShareData.fromBundle(launch.getBundleExtra(TrustedWebActivityIntentBuilder.EXTRA_SHARE_DATA)!!)
        assertEquals("https://pimote.example:8443/_share", target.action)
        assertEquals("POST", target.method)
        assertEquals("multipart/form-data", target.encodingType)
        assertEquals("files", target.params.files!!.single().name)
        assertEquals(listOf("*/*"), target.params.files!!.single().acceptedTypes)
        assertEquals(listOf(photo, document), data.uris)
    }
}
