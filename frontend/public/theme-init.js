// Apply the saved theme before first paint (external file so CSP can forbid inline scripts).
(function () {
  try {
    var t = localStorage.getItem("theme");
    var dark = t === "dark" || ((!t || t === "system") && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
  } catch (e) {}
})();
