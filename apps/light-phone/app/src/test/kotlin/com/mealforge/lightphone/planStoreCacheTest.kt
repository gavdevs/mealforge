package com.mealforge.lightphone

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
 * Read-cache behavior for [PlanStore] against the real fixture server.
 *
 * RED evidence: [PlanStore] does not accept a [ReadCache] yet, so the
 * light-phone test task fails to compile until the store restores, labels and
 * persists reads.
 */
class PlanStoreCacheTest {

    @Test
    fun cachedPlanIsVisibleBeforeAGatedRefreshAndMutationsStayDisabled() =
        planStoreWithServer { server ->
            val cache = ReadCache(MemoryPreferencesDataStore(), server.baseUrl)
            cache.savePlan(cachedPlan(1, "Cached plan", meals = listOf(cachedMeal(1))))

            server.gateNext("plans.byId", method = "GET")
            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = PlanStore(client, scope, 1, cache)
            try {
                val job = store.refresh()
                server.awaitGateStarted()

                val cached = store.awaitState { it.plan?.displayName == "Cached plan" }
                assertTrue("the background refresh is still running", cached.loading)
                assertTrue("cached-only content must be labelled stale", cached.isStale)
                assertNull("mutations must stay disabled while stale", store.rename("Too early"))
                assertEquals(0, server.requestCount("POST", "plans.rename"))

                server.releaseGate()
                withTimeout(5_000) { job.join() }

                val fresh = store.awaitState {
                    !it.loading && !it.isStale && it.plan?.displayName == "Fixture"
                }
                assertNull(fresh.error)
                val rename = store.rename("After refresh")
                assertNotNull("a confirmed refresh re-enables mutations", rename)
                withTimeout(5_000) { rename!!.join() }
                store.awaitState { it.plan?.displayName == "After refresh" && !it.pending }
                assertEquals(1, server.requestCount("POST", "plans.rename"))
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }

    @Test
    fun failedRefreshKeepsTheCachedPlanVisibleAndStale() = runBlocking {
        val url = "http://127.0.0.1:1"
        val cache = ReadCache(MemoryPreferencesDataStore(), url)
        cache.savePlan(cachedPlan(1, "Cached plan"))

        val scope = testScope()
        val client = MealforgeClient(url)
        val store = PlanStore(client, scope, 1, cache)
        try {
            store.refresh().join()

            val failed = store.state.value
            assertEquals("Cached plan", failed.plan?.displayName)
            assertTrue("cached content survives a failed refresh", failed.isStale)
            assertFalse(failed.loading)
            assertNotNull("the refresh failure must be visible", failed.error)
            assertNull("mutations stay disabled after a failure", store.rename("Blocked"))
        } finally {
            store.stop()
            client.close()
            scope.cancel()
        }
    }

    @Test
    fun successfulRefreshReplacesAndPersistsTheCachedPlan() =
        planStoreWithServer { server ->
            val cache = ReadCache(MemoryPreferencesDataStore(), server.baseUrl)
            cache.savePlan(cachedPlan(1, "Cached plan"))

            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = PlanStore(client, scope, 1, cache)
            try {
                withTimeout(5_000) { store.refresh().join() }

                val fresh = store.awaitState { !it.loading && !it.isStale }
                assertEquals("Fixture", fresh.plan?.displayName)
                assertEquals(
                    "the successful read replaces the persisted plan",
                    "Fixture",
                    cache.plan(1)?.value?.displayName,
                )
                assertTrue("the refreshed read is saved with a timestamp", (cache.plan(1)?.savedAt ?: 0) > 0)
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }

    @Test
    fun changingTheServerUrlNeverShowsThePreviousServersCachedPlan() =
        planStoreWithServer { server ->
            val dataStore = MemoryPreferencesDataStore()
            ReadCache(dataStore, "https://old.example").savePlan(cachedPlan(1, "Old server plan"))
            val cache = ReadCache(dataStore, server.baseUrl)
            assertNull("the old server's plan is not in the new server's cache", cache.plan(1))

            server.gateNext("plans.byId", method = "GET")
            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = PlanStore(client, scope, 1, cache)
            try {
                val job = store.refresh()
                server.awaitGateStarted()
                assertNull(
                    "a new server must not render the previous server's cached plan",
                    store.state.value.plan,
                )
                server.releaseGate()
                withTimeout(5_000) { job.join() }
                assertEquals("Fixture", store.state.value.plan?.displayName)
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }

    private fun testScope() = CoroutineScope(Dispatchers.Default + SupervisorJob())

    private fun planStoreWithServer(body: suspend (FixtureServer) -> Unit) = runBlocking {
        FixtureServer.start().use { server -> body(server) }
    }

    private suspend fun PlanStore.awaitState(
        timeoutMs: Long = 5_000,
        predicate: (PlanState) -> Boolean,
    ): PlanState = withTimeout(timeoutMs) { state.first(predicate) }
}
