package com.mealforge.lightphone

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Contract tests for the DataStore-backed read cache.
 *
 * RED evidence: [ReadCache] and [CachedRead] do not exist in this session.
 * These tests are the intended production API, not a test-only helper; the
 * light-phone test task fails to compile until the cache is implemented.
 */
class ReadCacheTest {

    @Test
    fun restoresPlanRecipeAndGroceryReadsForTheSameServer() = runBlocking {
        val dataStore = MemoryPreferencesDataStore()
        val cache = ReadCache(dataStore, "https://meals.test", now = { 1_700_000_000_000 })

        cache.savePlan(cachedPlan(1, "Cached plan", meals = listOf(cachedMeal(1))))
        cache.saveRecipe(cachedRecipe(1, "Cached recipe"))
        cache.saveGroceries(1, listOf(cachedGroceryItem(11, 1, "Cached milk")))

        val plan = cache.plan(1)
        assertNotNull("a saved plan must restore", plan)
        assertEquals("Cached plan", plan!!.value.displayName)
        assertEquals(listOf(1), plan.value.meals.map { it.mealId })
        assertEquals(1_700_000_000_000, plan.savedAt)

        val recipe = cache.recipe(1)
        assertNotNull("a saved recipe must restore", recipe)
        assertEquals("Cached recipe", recipe!!.value.title)

        val groceries = cache.groceries(1)
        assertNotNull("a saved grocery list must restore", groceries)
        assertEquals(listOf("Cached milk"), groceries!!.value.map { it.name })
    }

    @Test
    fun restoresEmptyActivePlanAsAConfirmedRead() = runBlocking {
        val cache = ReadCache(MemoryPreferencesDataStore(), "https://meals.test", now = { 7 })

        cache.saveActivePlan(null)

        val restored = cache.activePlan()
        assertNotNull("an empty active plan is a cacheable read", restored)
        assertNull(restored!!.value)
        assertEquals(7, restored.savedAt)
    }

    @Test
    fun keepsPlanListAndRecipeListRoutesSeparate() = runBlocking {
        val cache = ReadCache(MemoryPreferencesDataStore(), "https://meals.test")

        cache.savePlanList(PlanListKind.Active, listOf(cachedPlan(1, "Active")))
        cache.savePlanList(PlanListKind.Upcoming, listOf(cachedPlan(2, "Upcoming", status = "upcoming")))
        cache.savePlanList(PlanListKind.Completed, listOf(cachedPlan(3, "Completed", status = "completed")))
        cache.savePlanList(PlanListKind.Favorites, listOf(cachedPlan(4, "Favorite")))

        assertEquals(listOf("Active"), cache.planList(PlanListKind.Active)!!.value.map { it.displayName })
        assertEquals(listOf("Upcoming"), cache.planList(PlanListKind.Upcoming)!!.value.map { it.displayName })
        assertEquals(listOf("Completed"), cache.planList(PlanListKind.Completed)!!.value.map { it.displayName })
        assertEquals(listOf("Favorite"), cache.planList(PlanListKind.Favorites)!!.value.map { it.displayName })

        cache.saveRecipeList(null, true, null, listOf(cachedRecipeSummary(1, "Favorites")))
        cache.saveRecipeList("lemon", false, "dinner", listOf(cachedRecipeSummary(2, "Search")))
        cache.saveRecipeList(null, false, null, listOf(cachedRecipeSummary(3, "History")))

        assertEquals(
            listOf("Favorites"),
            cache.recipeList(null, true, null)!!.value.map { it.title },
        )
        assertEquals(
            listOf("Search"),
            cache.recipeList("lemon", false, "dinner")!!.value.map { it.title },
        )
        assertEquals(
            "changing the filter must not overwrite another filter's read",
            listOf("History"),
            cache.recipeList(null, false, null)!!.value.map { it.title },
        )
    }

    @Test
    fun keepsGroceryListsSeparatePerPlan() = runBlocking {
        val cache = ReadCache(MemoryPreferencesDataStore(), "https://meals.test")

        cache.saveGroceries(1, listOf(cachedGroceryItem(11, 1, "Plan one milk")))
        cache.saveGroceries(2, listOf(cachedGroceryItem(22, 2, "Plan two oats")))

        assertEquals(listOf("Plan one milk"), cache.groceries(1)!!.value.map { it.name })
        assertEquals(listOf("Plan two oats"), cache.groceries(2)!!.value.map { it.name })
    }

    @Test
    fun changingTheServerOriginNeverRestoresAnotherServersRead() = runBlocking {
        val dataStore = MemoryPreferencesDataStore()
        ReadCache(dataStore, "https://old.example").savePlan(cachedPlan(1, "Old server plan"))

        assertNull(
            "a different configured server must not see the old server's cache",
            ReadCache(dataStore, "https://new.example").plan(1),
        )
        assertNotNull(
            "the old server still restores its own read",
            ReadCache(dataStore, "https://old.example/").plan(1),
        )
    }

    @Test
    fun ignoresCorruptIncompatibleAndOversizedEntriesWithoutCrashing() = runBlocking {
        val dataStore = MemoryPreferencesDataStore()
        val cache = ReadCache(dataStore, "https://meals.test")

        cache.savePlan(cachedPlan(1, "Healthy"))
        dataStore.rewriteStoredStrings { "{not-json" }
        assertNull("corrupt JSON is not a cached read", cache.plan(1))

        cache.savePlan(cachedPlan(1, "Healthy"))
        dataStore.rewriteStoredStrings { "42" }
        assertNull("valid JSON with the wrong shape is not a cached read", cache.plan(1))

        cache.savePlan(cachedPlan(1, "Healthy"))
        dataStore.rewriteStoredStrings { "x".repeat(1_000_000) }
        assertNull("an oversized entry is not a cached read", cache.plan(1))

        cache.savePlan(cachedPlan(1, "Replacement"))
        assertEquals(
            "a later successful read replaces the ignored entry",
            "Replacement",
            cache.plan(1)!!.value.displayName,
        )
    }

    @Test
    fun boundsStoredEntriesAcrossPlansAndRefreshes() = runBlocking {
        val dataStore = MemoryPreferencesDataStore()
        var tick = 0L
        val cache = ReadCache(dataStore, "https://meals.test", now = { tick++ })

        repeat(200) { index ->
            cache.savePlan(cachedPlan(index + 1, "Plan ${index + 1}"))
        }

        val stored = dataStore.storedStrings()
        assertTrue("cache storage must stay bounded, found ${stored.size} entries", stored.size <= 64)
        assertTrue(
            "cache storage must stay bounded, found ${stored.sumOf { it.length }} characters",
            stored.sumOf { it.length } <= 256_000,
        )
        assertNull("the oldest read must be evicted", cache.plan(1))
        assertEquals("the newest read must survive", "Plan 200", cache.plan(200)!!.value.displayName)
    }
}
