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
 * Read-cache behavior for [RecipeStore] against the real fixture server.
 *
 * RED evidence: [RecipeStore] does not accept a [ReadCache] yet, so the
 * light-phone test task fails to compile until the store restores, labels and
 * persists reads.
 */
class RecipeStoreCacheTest {

    @Test
    fun cachedRecipeIsVisibleBeforeAGatedRefreshAndMutationsStayDisabled() =
        recipeStoreWithServer { server ->
            val cache = ReadCache(MemoryPreferencesDataStore(), server.baseUrl)
            cache.saveRecipe(cachedRecipe(1, "Cached recipe"))

            server.gateNext("recipes.byId", method = "GET")
            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = RecipeStore(client, scope, 1, cache)
            try {
                val job = store.refresh()
                server.awaitGateStarted()

                val cached = store.awaitState { it.recipe?.title == "Cached recipe" }
                assertTrue("the background refresh is still running", cached.loading)
                assertTrue("cached-only content must be labelled stale", cached.isStale)
                assertNull("mutations must stay disabled while stale", store.toggleFavorite())
                assertEquals(0, server.requestCount("POST", "recipes.toggleFavorite"))

                server.releaseGate()
                withTimeout(5_000) { job.join() }

                val fresh = store.awaitState {
                    !it.loading && !it.isStale && it.recipe?.title == "Lemon chicken"
                }
                assertNull(fresh.error)
                assertNotNull("a confirmed refresh re-enables mutations", store.toggleFavorite())
                store.awaitState { it.recipe?.isFavorite == true && !it.pending }
                assertEquals(1, server.requestCount("POST", "recipes.toggleFavorite"))
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }

    @Test
    fun failedRefreshKeepsTheCachedRecipeVisibleAndStale() = runBlocking {
        val url = "http://127.0.0.1:1"
        val cache = ReadCache(MemoryPreferencesDataStore(), url)
        cache.saveRecipe(cachedRecipe(1, "Cached recipe"))

        val scope = testScope()
        val client = MealforgeClient(url)
        val store = RecipeStore(client, scope, 1, cache)
        try {
            store.refresh().join()

            val failed = store.state.value
            assertEquals("Cached recipe", failed.recipe?.title)
            assertTrue("cached content survives a failed refresh", failed.isStale)
            assertFalse(failed.loading)
            assertNotNull("the refresh failure must be visible", failed.error)
            assertNull("mutations stay disabled after a failure", store.toggleFavorite())
        } finally {
            store.stop()
            client.close()
            scope.cancel()
        }
    }

    @Test
    fun successfulRefreshReplacesAndPersistsTheCachedRecipe() =
        recipeStoreWithServer { server ->
            val cache = ReadCache(MemoryPreferencesDataStore(), server.baseUrl)
            cache.saveRecipe(cachedRecipe(1, "Cached recipe"))

            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = RecipeStore(client, scope, 1, cache)
            try {
                withTimeout(5_000) { store.refresh().join() }

                val fresh = store.awaitState { !it.loading && !it.isStale }
                assertEquals("Lemon chicken", fresh.recipe?.title)
                assertEquals(
                    "the successful read replaces the persisted recipe",
                    "Lemon chicken",
                    cache.recipe(1)?.value?.title,
                )
                assertTrue("the refreshed read is saved with a timestamp", (cache.recipe(1)?.savedAt ?: 0) > 0)
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }

    @Test
    fun changingTheServerUrlNeverShowsThePreviousServersCachedRecipe() =
        recipeStoreWithServer { server ->
            val dataStore = MemoryPreferencesDataStore()
            ReadCache(dataStore, "https://old.example").saveRecipe(cachedRecipe(1, "Old server recipe"))
            val cache = ReadCache(dataStore, server.baseUrl)
            assertNull("the old server's recipe is not in the new server's cache", cache.recipe(1))

            server.gateNext("recipes.byId", method = "GET")
            val scope = testScope()
            val client = MealforgeClient(server.baseUrl)
            val store = RecipeStore(client, scope, 1, cache)
            try {
                val job = store.refresh()
                server.awaitGateStarted()
                assertNull(
                    "a new server must not render the previous server's cached recipe",
                    store.state.value.recipe,
                )
                server.releaseGate()
                withTimeout(5_000) { job.join() }
                assertEquals("Lemon chicken", store.state.value.recipe?.title)
            } finally {
                store.stop()
                client.close()
                scope.cancel()
            }
        }

    private fun testScope() = CoroutineScope(Dispatchers.Default + SupervisorJob())

    private fun recipeStoreWithServer(body: suspend (FixtureServer) -> Unit) = runBlocking {
        FixtureServer.start().use { server -> body(server) }
    }

    private suspend fun RecipeStore.awaitState(
        timeoutMs: Long = 5_000,
        predicate: (RecipeState) -> Boolean,
    ): RecipeState = withTimeout(timeoutMs) { state.first(predicate) }
}
