// The deck in the hero, the screens, and one copy button.
// No framework, no build step. Without it the page still reads: the first
// card is in the HTML, and the dot says 3.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var root = document.documentElement;
  var reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === "text") n.textContent = attrs[k];
      else if (k === "onclick") n.addEventListener("click", attrs[k]);
      else n.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { n.append(c); });
    return n;
  }

  // ---- three things waiting, made up but shaped like the real ones ----
  var DECK = [
    {
      project: "Carrier", hue: "#2b4fb5", agent: "Forge", did: "asked 12 minutes ago",
      title: "Where should failed labels wait before a retry?",
      context: "Jobs are lost when a printer drops off the network.",
      choices: [
        ["Postgres, next to the jobs table", "Forge is building it on Postgres."],
        ["Redis, with the other queues", "Forge is adding a queue in Redis."],
        ["In memory, and accept the loss on restart", "Forge is keeping it simple, as you asked."],
      ],
    },
    {
      project: "Carrier", hue: "#2b4fb5", agent: "Scout", did: "finished 4 minutes ago",
      title: "Sort parcel events by scan time before saving",
      facts: true,
    },
    {
      project: "Herald", hue: "#7445dd", agent: "Quill", did: "asked just now",
      title: "Should the email name the driver, or keep saying \u201cyour courier\u201d?",
      context: "It goes to about 4,000 people a day.",
      choices: [
        ["Name the driver", "Quill is rewriting the email with a name in it."],
        ["Keep \u201cyour courier\u201d", "Quill is leaving that line alone."],
      ],
    },
  ];
  var at = 0;

  function count() {
    var left = DECK.length - at;
    ["dot", "dock-dot"].forEach(function (id) {
      var d = $(id);
      d.textContent = left || (id === "dock-dot" ? "0" : "");
      d.setAttribute("aria-label", left ? left + (left === 1 ? " thing is" : " things are") + " waiting on you in the demo" : "Nothing is waiting on you");
      d.classList.remove("bump");
      void d.offsetWidth;
      if (left < DECK.length) d.classList.add("bump");
    });
    root.classList.toggle("is-clear", left === 0);
    document.querySelector(".stack").dataset.left = left;
  }

  function build() {
    var item = DECK[at];
    if (!item) return finished();
    var body = el("div", { class: "card-body" }, [
      el("p", { class: "who" }, [el("span", { class: "face", text: item.agent[0] }), el("b", { text: item.agent }), " " + item.did]),
      el("h2", { text: item.title }),
    ]);
    if (item.context) body.append(el("p", { class: "context", text: item.context }));
    if (item.choices) {
      body.append(el("div", { class: "choices" }, item.choices.map(function (c) {
        return el("button", { type: "button", text: c[0], onclick: function () { answer(c[1]); } });
      })));
    }
    if (item.facts) {
      body.append(
        el("ul", { class: "facts" }, [
          el("li", {}, [el("b", { text: "3 files changed" }), el("span", { class: "plus", text: "+161" }), " ", el("span", { class: "minus", text: "-18" }), el("span", { text: ", and every check passed" })]),
          el("li", {}, [el("b", { text: "Decided without asking" }), el("span", { text: "Kept the original arrival time in its own column" })]),
          el("li", {}, [el("b", { text: "You also need to" }), el("span", { text: "Run migration 0042 before the deploy" })]),
        ]),
        el("div", { class: "verdict" }, [
          el("button", { type: "button", text: "Approve", onclick: function () { answer("Scout has your approval."); } }),
          el("button", { type: "button", text: "Send it back", onclick: function () { answer("Scout is taking another look."); } }),
        ])
      );
    }
    var head = el("header", { class: "card-head" }, [el("span", { class: "tile", text: item.project[0] }), el("b", { text: item.project })]);
    var card = el("article", { class: "card in", id: "card" }, [head, body]);
    card.style.setProperty("--hue", item.hue);
    return card;
  }

  function finished() {
    var mark = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    mark.setAttribute("class", "mark");
    mark.setAttribute("viewBox", "32 32 192 192");
    mark.setAttribute("aria-hidden", "true");
    var p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", $("closed").querySelector("path").getAttribute("d"));
    mark.append(p);
    return el("article", { class: "card clear in", id: "card" }, [
      mark,
      el("h2", { text: "Nothing is waiting on you" }),
      el("p", { text: "So the frame has closed. This is what Relay looks like when you can get on with your day." }),
      el("button", { type: "button", class: "button", text: "Play it again", onclick: function () { at = 0; next(""); } }),
    ]);
  }

  function next(said) {
    var old = $("card");
    var card = build();
    var swap = function () {
      old.replaceWith(card);
      var first = card.querySelector("button");
      if (first) first.focus({ preventScroll: true });
    };
    $("hint").textContent = said;
    count();
    if (reduced) return swap();
    old.classList.remove("in");
    old.classList.add("out");
    setTimeout(swap, 290);
  }

  function answer(said) {
    if ($("card").classList.contains("out")) return;
    at += 1;
    next(said);
  }

  $("card").querySelectorAll(".choices button").forEach(function (b, i) {
    b.addEventListener("click", function () { answer(DECK[0].choices[i][1]); });
  });
  document.querySelector(".stack").dataset.left = DECK.length;

  // ---- screens ----
  var SCREENS = {
    chat: ["People and agents talk in one chat. Hand a message to an agent, start a thread, or make it an issue.",
      "A project chat in Relay. People and agents talk in one place, with open issues and questions listed beside it."],
    review: ["Finished work arrives in the same shape every time: what changed, what the agent decided alone, what is left for you, and how to check it.",
      "A review in Relay, with the changed files on the left and the verdict buttons on the right."],
    board: ["Issues move across the board as agents work on them. The same work also shows as a timeline and a calendar.",
      "A project board in Relay with issues in columns from backlog to in review."],
    idea: ["Sketch before anyone builds. Agents read the board and draw on it, and a note becomes an issue when it is ready.",
      "An idea board in Relay with notes, shapes and arrows."],
  };
  var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'));
  function show(tab) {
    var name = tab.dataset.shot;
    tabs.forEach(function (t) {
      t.setAttribute("aria-selected", String(t === tab));
      t.tabIndex = t === tab ? 0 : -1;
    });
    $("shot").setAttribute("aria-labelledby", tab.id);
    $("shot").querySelectorAll("source").forEach(function (s) {
      s.srcset = s.getAttribute("srcset").replace(/shots\/[a-z]+/, "shots/" + name);
    });
    $("shot-img").src = "shots/" + name + "-light.webp";
    $("shot-img").alt = SCREENS[name][1];
    $("shot-text").textContent = SCREENS[name][0];
  }
  tabs.forEach(function (tab, i) {
    tab.addEventListener("click", function () { show(tab); });
    tab.addEventListener("keydown", function (e) {
      var step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      var to = tabs[(i + step + tabs.length) % tabs.length];
      show(to);
      to.focus();
    });
  });

  // ---- copy ----
  $("copy").addEventListener("click", function () {
    var b = this;
    var say = function (t) {
      b.textContent = t;
      setTimeout(function () { b.textContent = "Copy"; }, 1800);
    };
    var pick = function () {
      // No clipboard access: select it, so the usual shortcut works.
      getSelection().selectAllChildren($("cmd"));
      say("Selected");
    };
    if (!navigator.clipboard) return pick();
    navigator.clipboard.writeText($("cmd").textContent).then(function () { say("Copied"); }, pick);
  });
})();
