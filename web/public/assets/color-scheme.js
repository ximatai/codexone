try {
  if (localStorage.getItem("codexone.color-scheme") === "dark") {
    document.documentElement.dataset.mantineColorScheme = "dark";
    document.querySelector('meta[name="color-scheme"]').content = "dark";
  }
} catch {
  // Keep the initial light scheme when browser storage is unavailable.
}
