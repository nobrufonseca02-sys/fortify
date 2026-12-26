/* global window, document, sessionStorage, URL */
/*
 * Botão "Voltar ao FortifyOS", no visual do FortifyOS.
 * Só aparece para quem chegou pelo painel central, e vale enquanto a aba estiver aberta. Visitante comum não vê nada.
 * O mesmo arquivo é usado nos projetos abertos pelo painel. Não lê nem envia dado algum.
 */
(function () {
  var PORTAL = "https://fortify-os.vercel.app";
  var KEY = "fortifyos.portal";
  var fromPortal = false;
  try {
    fromPortal = document.referrer !== "" && new URL(document.referrer).origin === PORTAL;
  } catch {
    // endereço de origem ilegível: trata como visitante comum
  }
  try {
    if (fromPortal) sessionStorage.setItem(KEY, "1");
    fromPortal = sessionStorage.getItem(KEY) === "1";
  } catch {
    // armazenamento bloqueado: o botão vale só nesta página
  }
  if (!fromPortal) return;

  var SHADOW = "inset 0 0 0 1px rgba(255,255,255,.6), inset 0 1.5px 1px #fff, 0 1px 2px rgba(40,30,20,.12), 0 14px 32px -12px rgba(20,15,10,.45)";

  function shape(name, attributes) {
    var node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (var key in attributes) node.setAttribute(key, attributes[key]);
    return node;
  }

  function mount() {
    if (document.getElementById("voltar-fortifyos")) return;
    var link = document.createElement("a");
    link.id = "voltar-fortifyos";
    link.href = PORTAL + "/clientes";
    link.style.cssText =
      "position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:60;transform:translateX(-50%);" +
      "display:inline-flex;align-items:center;gap:10px;height:44px;padding:0 18px 0 8px;border-radius:9999px;" +
      "font:600 14px/1 Urbanist,system-ui,-apple-system,'Segoe UI',sans-serif;letter-spacing:0;white-space:nowrap;text-decoration:none;color:#181715;" +
      "background:linear-gradient(135deg,rgba(255,255,255,.9),rgba(255,255,255,.7));" +
      "-webkit-backdrop-filter:blur(20px) saturate(1.35);backdrop-filter:blur(20px) saturate(1.35);" +
      "transition:transform .18s cubic-bezier(.32,.72,0,1)";
    link.style.boxShadow = SHADOW;

    var mark = shape("svg", { viewBox: "0 0 1024 1024", width: "28", height: "28", "aria-hidden": "true" });
    mark.style.cssText = "display:block;flex:none;width:28px;height:28px";
    mark.appendChild(shape("rect", { width: "1024", height: "1024", rx: "512", fill: "#1800ad" }));
    mark.appendChild(shape("path", { d: "M330 344H694L620 420H422V620L330 710ZM472 474H567L472 569Z", fill: "#fff" }));
    link.appendChild(mark);
    link.appendChild(document.createTextNode("Voltar ao FortifyOS"));

    var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var move = function (value) {
      return function () {
        if (!still) link.style.transform = "translateX(-50%)" + value;
      };
    };
    link.addEventListener("mouseenter", move(" translateY(-2px)"));
    link.addEventListener("mouseleave", move(""));
    link.addEventListener("pointerdown", move(" scale(.96)"));
    link.addEventListener("pointerup", move(""));
    document.body.appendChild(link);

    // Barra fixa no rodapé (aviso de cookies, por exemplo): o botão sobe para não cobrir nada.
    var place = function () {
      var height = window.innerHeight;
      var lift = 0;
      link.style.pointerEvents = "none";
      [-0.45, 0, 0.45].forEach(function (side) {
        var node = document.elementFromPoint(window.innerWidth / 2 + side * link.offsetWidth, height - 38);
        while (node && node !== document.body && node !== document.documentElement) {
          var box = node.getBoundingClientRect();
          if (window.getComputedStyle(node).position === "fixed" && box.bottom >= height - 24 && box.height < height / 2) lift = Math.max(lift, height - box.top);
          node = node.parentElement;
        }
      });
      link.style.pointerEvents = "";
      link.style.bottom = lift ? lift + 12 + "px" : "calc(16px + env(safe-area-inset-bottom,0px))";
    };
    place();
    window.setInterval(place, 700);
  }

  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount);
})();
