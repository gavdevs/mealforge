package com.mealforge.lightphone

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Read-cache behavior for [GroceryStore] over the real Ktor/OkHttp client.
 *
 * RED evidence: [GroceryStore] does not accept a [ReadCache] yet, so the
 * light-phone test task fails to compile until the store restores, labels and
 * persists the active plan and grocery items.
 */
class GroceryStoreCacheTest {

    @Test
    fun cachedGroceriesAreVisibleBeforeAGatedRefreshAndMutationsStayDisabled() =
        runBlocking {
            GroceryTestServer().use { server ->
                val plan = GroceryTestServer.TestPlan(42, "Tracer Kitchen", "active")
                server.setPlan(plan)
                server.setItems(listOf(serverItem(11, "Fresh milk")))

                val cache = ReadCache(MemoryPreferencesDataStore(), server.baseUrl)
                cache.saveActivePlan(cachedPlan(42, "Cached plan"))
                cache.saveGroceries(42, listOf(cachedGroceryItem(11, 42, "Cached milk")))

                val started = CountDownLatch(1)
                val release = CountDownLatch(1)
                server.gateNextItemsRead(started, release)

                val scope = testScope()
                val client = MealforgeClient(server.baseUrl)
                val store = GroceryStore(client, scope, cache = cache)
                try {
                    val job = store.refresh()
                    assertTrue(
                        "the refresh never reached the grocery list endpoint",
                        started.await(5, TimeUnit.SECONDS),
                    )

                    val cached = store.awaitState { it.items.any { item -> item.name == "Cached milk" } }
                    assertEquals("Cached plan", cached.plan?.displayName)
                    assertTrue("the background refresh is still running", cached.loading)
                    assertTrue("cached-only content must be labelled stale", cached.isStale)
                    assertNull("check-off stays disabled while stale", store.setChecked(11, true))
                    assertNull(
                        "manual adds stay disabled while stale",
                        store.addManualItem("Paper towels", null, null),
                    )
                    assertTrue(server.posts("grocery.setChecked").isEmpty())
                    assertTrue(server.posts("grocery.addManualItem").isEmpty())

                    release.countDown()
                    withTimeout(5_000) { job.join() }

                    val fresh = store.awaitState { !it.loading && !it.isStale }
                    assertEquals(listOf("Fresh milk"), fresh.items.map { it.name })
                    val check = store.setChecked(11, true)
                    assertNotNull("a confirmed refresh re-enables writes", check)
                    withTimeout(5_000) { check!!.join() }
                    assertEquals(
                        "the server-confirmed check is published",
                        true,
                        store.state.value.items.single { it.id == 11 }.checked,
                    )
                } finally {
                    store.stop()
                    client.close()
                    scope.cancel()
                }
            }
        }

    @Test
    fun failedRefreshKeepsTheCachedGroceriesVisibleAndStale() = runBlocking {
        val url = "http://127.0.0.1:1"
        val cache = ReadCache(MemoryPreferencesDataStore(), url)
        cache.saveActivePlan(cachedPlan(42, "Cached plan"))
        cache.saveGroceries(42, listOf(cachedGroceryItem(11, 42, "Cached milk")))

        val scope = testScope()
        val client = MealforgeClient(url)
        val store = GroceryStore(client, scope, cache = cache)
        try {
            store.refresh().join()

            val failed = store.state.value
            assertEquals("Cached plan", failed.plan?.displayName)
            assertEquals(listOf("Cached milk"), failed.items.map { it.name })
            assertTrue("cached content survives a failed refresh", failed.isStale)
            assertFalse(failed.loading)
            assertNotNull("the refresh failure must be visible", failed.error)
            assertNull("check-off stays disabled after a failure", store.setChecked(11, true))
            assertNull(
                "manual adds stay disabled after a failure",
                store.addManualItem("Paper towels", null, null),
            )
        } finally {
            store.stop()
            client.close()
            scope.cancel()
        }
    }

    @Test
    fun successfulRefreshReplacesAndPersistsTheCachedGroceries() = runBlocking {
        GroceryTestServer().use { server ->
            server.setPlan(GroceryTestServer.TestPlan(42, "Tracer Kitchen", "active"))
            server.setItems(listOf(serverItem(11, "Fresh milk"), serverItem(12, "Fresh oats")))

            val cache = ReadCache(MemoryPreferencesDataStore(), server.baseUrl)
            cache.saveActivePlan(cachedPlan(42, "Cached plan"))
            cache.saveGroceries(42, listOf(cachedGroceryItem(11, 42, "Cached milk")))

            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = GroceryStore(client, scope, cache = cache)
            try {
                withTimeout(5_000) { store.refresh().join() }

                val fresh = store.awaitState { !it.loading && !it.isStale }
                assertEquals(listOf("Fresh milk", "Fresh oats"), fresh.items.map { it.name })
                assertEquals(
                    "the active plan is persisted with the list",
                    42,
                    cache.activePlan()?.value?.planId,
                )
                assertEquals(
                    "the successful read replaces the persisted grocery list",
                    listOf("Fresh milk", "Fresh oats"),
                    cache.groceries(42)?.value?.map { it.name },
                )
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }
    }

    @Test
    fun changingTheServerUrlNeverShowsThePreviousServersCachedGroceries() = runBlocking {
        GroceryTestServer().use { server ->
            server.setPlan(GroceryTestServer.TestPlan(42, "Tracer Kitchen", "active"))
            server.setItems(listOf(serverItem(11, "Fresh milk")))

            val dataStore = MemoryPreferencesDataStore()
            ReadCache(dataStore, "https://old.example").saveActivePlan(cachedPlan(42, "Old server plan"))
            ReadCache(dataStore, "https://old.example")
                .saveGroceries(42, listOf(cachedGroceryItem(11, 42, "Old server milk")))
            val cache = ReadCache(dataStore, server.baseUrl)
            assertNull("the old server's list is not in the new server's cache", cache.activePlan())

            val started = CountDownLatch(1)
            val release = CountDownLatch(1)
            server.gateNextItemsRead(started, release)

            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = GroceryStore(client, scope, cache = cache)
            try {
                val job = store.refresh()
                assertTrue(started.await(5, TimeUnit.SECONDS))
                assertNull(
                    "a new server must not render the previous server's cached list",
                    store.state.value.plan,
                )
                assertTrue(store.state.value.items.isEmpty())
                release.countDown()
                withTimeout(5_000) { job.join() }
                assertEquals(listOf("Fresh milk"), store.state.value.items.map { it.name })
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }
    }

    private fun serverItem(id: Int, name: String) = GroceryTestServer.TestItem(
        id = id,
        planId = 42,
        name = name,
        quantityText = "1 cup",
        section = "pantry",
        checked = false,
        isManual = false,
        sortOrder = id,
    )

    private fun testScope() = CoroutineScope(Dispatchers.Default + SupervisorJob())

    private suspend fun GroceryStore.awaitState(
        timeoutMs: Long = 5_000,
        predicate: (GroceryState) -> Boolean,
    ): GroceryState = withTimeout(timeoutMs) { state.first(predicate) }
}
