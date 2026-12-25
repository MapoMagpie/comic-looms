import { IS_MOBILE, Oriented, saveConf } from "../config";
import { FetchState, IMGFetcher } from "../img-fetcher";
import { Debouncer } from "../utils/debouncer";
import { sleep } from "../utils/sleep";
import { Elements } from "./html";
import q from "../utils/query-element";
import { VideoControl } from "./video-control";
import EBUS from "../event-bus";
import { Chapter } from "../page-fetcher";
import queryCSSRules from "../utils/query-cssrules";
import { Scroller } from "../utils/scroller";
import { calculateDistance, TouchManager } from "../utils/touch";
import { DEFAULT_THUMBNAIL } from "../img-node";
import { ADAPTER } from "../platform/adapt";
import { HTMLUgoiraElement } from "../utils/ugoira";
import { SubData } from "../platform/platform";

import { AnimationControl } from "./animation-control";
import { AppEventIDInAnimation } from "./event";
import { MediaKind } from "../utils/media-action";
import { focusReaderSurface } from "../utils/reader-focus";

type MediaElement = HTMLImageElement | HTMLVideoElement | HTMLUgoiraElement;
type ViewportAxis = "x" | "y";
type ViewportPosition = {
  center: number,
  end: number,
  start: number,
};

export class BigImageFrameManager {
  root: HTMLElement;
  container: HTMLElement;
  observer: IntersectionObserver;
  intersectingElements: HTMLElement[] = [];
  renderingElements: HTMLElement[] = [];
  currentIndex: number = 0;
  preventStep: { ele?: HTMLElement, ani?: Animation, currentPreventFinished: boolean } = { currentPreventFinished: false };
  debouncer: Debouncer;
  callbackOnWheel?: () => void;
  visible: boolean = false;
  html: Elements;
  vidController?: VideoControl;
  private animationController?: AnimationControl;
  private activeMedia?: HTMLElement;
  chapterIndex: number = 0;
  getChapter: (index: number) => Chapter;
  loadingHelper: HTMLElement;
  currLoadingState: Map<number, number> = new Map();

  scrollerY: Scroller;
  scrollerX: Scroller;
  lastMouse?: { x: number, y: number };
  pageNumInChapter: number[] = [];
  oriented: Oriented = "next";
  lastViewportSyncAt: number = 0;
  // When bifm opens an image, the IntersectionObserver will immediately start detecting and rendering after 50 milliseconds, 
  // but we want to only start rendering when the corresponding image index is detected.
  intersectingIndexLock: boolean = false;

  constructor(HTML: Elements, getChapter: (index: number) => Chapter) {
    this.html = HTML;
    this.root = HTML.bigImageFrame;
    this.debouncer = new Debouncer();
    this.getChapter = getChapter;
    this.scrollerY = new Scroller(this.root);
    this.scrollerX = new Scroller(this.root, undefined, "x");
    this.scrollerY.onScrolled = () => this.syncCurrentFromViewportThrottled();
    this.scrollerX.onScrolled = () => this.syncCurrentFromViewportThrottled();

    this.container = document.createElement("div");
    this.container.classList.add("bifm-container");
    switch (ADAPTER.conf.readMode) {
      case "continuous":
        this.container.classList.add("bifm-container-vert");
        break;
      case "pagination":
        this.container.classList.add("bifm-container-page");
        break;
      case "horizontal":
        this.container.classList.add("bifm-container-hori");
        break;
    }
    this.observer = new IntersectionObserver((entries) => this.intersecting(entries), { root: this.root });
    this.root.appendChild(this.container);

    this.initEvent();

    EBUS.subscribe("pf-on-appended", (_total, nodes, chapterIndex) => {
      if (chapterIndex !== this.chapterIndex) return;
      this.append(nodes);
    });
    EBUS.subscribe("pf-change-chapter", index => {
      this.detachMedia();
      this.chapterIndex = Math.max(0, index);
      this.container.innerHTML = "";
    });

    EBUS.subscribe("imf-on-click", (imf) => this.show(imf));
    EBUS.subscribe("imf-on-finished", (index, success, imf) => {
      if (imf.chapterIndex !== this.chapterIndex) return;
      this.currLoadingState.delete(index);
      this.debouncer.addEvent("FLUSH-LOADING-HELPER", () => this.flushLoadingHelper(), 20);
      if (!success) return;
      const current = this.renderingElements.find(element => parseIndex(element) === index);
      if (!current) return;
      current.innerHTML = "";
      current.appendChild(this.newMediaNode(imf));
      if (this.visible && index === this.currentIndex) this.tryPlayVideo(current.firstElementChild as HTMLElement);
    });
    EBUS.subscribe("imf-resize", (imf) => {
      if (imf.chapterIndex !== this.chapterIndex) return;
      this.onResize(imf);
    });
    EBUS.subscribe("bifm-rotate-image", () => this.rotate(true));

    this.loadingHelper = document.createElement("span");
    this.loadingHelper.id = "bifm-loading-helper";
    this.root.appendChild(this.loadingHelper);

    EBUS.subscribe("imf-download-state-change", (imf) => {
      if (imf.chapterIndex !== this.chapterIndex) return;
      const [start, end] = [this.currentIndex, this.currentIndex + (ADAPTER.conf.readMode !== "pagination" ? 1 : ADAPTER.conf.paginationIMGCount)];
      if (imf.index < start || imf.index >= end) return;
      this.currLoadingState.set(imf.index, Math.floor(imf.downloadState.loaded / imf.downloadState.total * 100));
      this.debouncer.addEvent("FLUSH-LOADING-HELPER", () => this.flushLoadingHelper(), 20);
    });
    // enable auto page
    new AutoPage(this, HTML.autoPageBTN);
  }

  onResize(imf: IMGFetcher) {
    const element = this.container.querySelector<HTMLElement>(`div[d-index="${imf.index}"]`);
    const current = this.container.querySelector<HTMLElement>(`div[d-index="${this.currentIndex}"]`);
    if (!element || !current) return;
    if (ADAPTER.conf.readMode === "continuous") {
      const currOffsetTop = current.offsetTop;
      const currScrollTop = this.root.scrollTop;
      element.style.aspectRatio = imf.ratio().toString();
      if (currOffsetTop !== current.offsetTop) {
        this.root.scrollTop = current.offsetTop + (currOffsetTop - currScrollTop);
      }
    } else {
      const currOffsetLeft = current.offsetLeft;
      const currScrollLeft = this.root.scrollLeft;
      element.style.aspectRatio = imf.ratio().toString();
      if (ADAPTER.conf.readMode === "pagination" && imf.index === this.currentIndex) {
        this.jumpTo(this.currentIndex);
      } else if (currOffsetLeft !== current.offsetLeft) {
        this.root.scrollLeft = current.offsetLeft - (currOffsetLeft - currScrollLeft);
      }
    }
  }

  intersecting(entries: IntersectionObserverEntry[]) {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        const element = entry.target as HTMLElement;
        const index = parseIndex(element);
        if (index === -1) continue;
        this.intersectingElements.push(element);
      } else {
        const index = this.intersectingElements.indexOf(entry.target as HTMLElement);
        if (index > -1) this.intersectingElements.splice(index, 1);
      }
    }
    if (this.intersectingIndexLock) {
      const hasCurrentIndex = this.intersectingElements.find(elem => this.currentIndex === parseIndex(elem));
      if (hasCurrentIndex) {
        this.intersectingIndexLock = false;
      } else {
        return;
      }
    }
    this.debouncer.addEvent("rendering-images", () => this.rendering(), 50);
  }

  rendering() {
    const sorting = this.intersectingElements.map((elem) => ({ index: parseIndex(elem), elem }));
    // make sure intersectingElements in order in the document flow
    sorting.filter(e => e.index > -1).sort((a, b) => a.index - b.index);
    if (ADAPTER.conf.reversePages) sorting.reverse();
    const intersecting = sorting.map(e => e.elem);
    if (intersecting.length === 0) return;
    // extend the renderingElements array to pre-decode the image
    let sibling: HTMLElement | null = intersecting[0];
    let [count, limit] = [0, ADAPTER.conf.paginationIMGCount + 1];
    while ((sibling = sibling.previousElementSibling as HTMLElement | null) && count < limit) {
      intersecting.unshift(sibling);
      count++;
    }
    sibling = intersecting[intersecting.length - 1];
    count = 0;
    while ((sibling = sibling.nextElementSibling as HTMLElement | null) && count < limit) {
      intersecting.push(sibling);
      count++;
    }

    const unrender = [];
    const rendered = [];
    for (const elem of this.renderingElements) {
      if (intersecting.includes(elem)) {
        rendered.push(elem);
      } else {
        unrender.push(elem);
      }
    }
    unrender.forEach(ele => {
      if (this.activeMedia && ele.contains(this.activeMedia)) this.detachMedia();
      ele.innerHTML = "";
    });
    for (const elem of intersecting) {
      if (!rendered.includes(elem)) {
        if (this.activeMedia && elem.contains(this.activeMedia)) this.detachMedia();
        elem.innerHTML = "";
        const imf = this.getIMF(elem);
        if (imf) {
          elem.appendChild(this.newMediaNode(imf));
        }
      }
    }
    this.renderingElements = intersecting;
  }

  getIMF(element: HTMLElement): IMGFetcher | null {
    const index = parseIndex(element);
    if (index === -1 || isNaN(index)) return null;
    const queue = this.getChapter(this.chapterIndex).filteredQueue;
    return queue[index] ?? null;
  }

  initEvent() {
    this.root.addEventListener("wheel", (event) => this.onWheel(
      new WheelEvent("wheel", {
        deltaY: ADAPTER.conf.scrollingDelta * (event.deltaY < 0 ? -1 : 1),
        buttons: event.buttons, button: event.button,
      }),
      undefined,
      undefined,
      undefined,
      event));
    this.root.addEventListener("scroll", (event) => this.onScroll(event), { passive: false });
    // for click
    this.root.addEventListener("mousedown", (mdevt) => {
      if (mdevt.button !== 0) return;
      if ((mdevt.target as HTMLElement).classList.contains("img-land")) return;
      let moved = false;
      const start = { x: mdevt.clientX, y: mdevt.clientY };
      let last = { x: mdevt.clientX, y: mdevt.clientY };
      let elementsWidth: number | undefined = undefined;
      const abort = new AbortController();
      const [scrollTop, scrollLeft] = [this.root.scrollTop, this.root.scrollLeft];
      // mouseup 
      this.root.addEventListener("mouseup", (muevt) => {
        abort.abort();
        if (!moved) { // just click
          this.hidden(muevt);
        } else if (ADAPTER.conf.magnifier && ADAPTER.conf.imgScale === 100) { // restore scale
          this.scaleBigImages(1, 0, ADAPTER.conf.imgScale, false);
          [this.root.scrollTop, this.root.scrollLeft] = [scrollTop, scrollLeft];
        }
        moved = false;
      }, { once: true });

      // for mouse move, magnifier
      this.root.addEventListener("mousemove", (mmevt) => {
        if (ADAPTER.conf.dragImageOut) {
          moved = true;
          return;
        };
        if (IS_MOBILE) return;
        if (!moved) { // first move
          // calculate the distance moved, if the distance is too short then return;
          const dist = calculateDistance(start, { x: mmevt.clientX, y: mmevt.clientY });
          if (dist < 20) return;
          // temporarily zoom if img not scale
          if (ADAPTER.conf.magnifier && ADAPTER.conf.imgScale === 100) {
            this.scaleBigImages(1, 0, 150, false);
          }
          // calculate current elements total width, for stickyMouse limit
          if (ADAPTER.conf.readMode === "pagination") {
            const showing = this.intersectingElements;
            if (showing.length > 0) {
              elementsWidth = showing[showing.length - 1].offsetLeft + showing[showing.length - 1].offsetWidth - showing[0].offsetLeft;
            }
          }
        }
        moved = true;
        this.debouncer.addEvent("BIG-IMG-MOUSE-MOVE", () => {
          stickyMouse(this.root, mmevt, last, elementsWidth);
          last = { x: mmevt.clientX, y: mmevt.clientY };
        }, 5);
      }, { signal: abort.signal });
    });
    // touch
    new TouchManager(this.root, {
      start: () => {
        if (ADAPTER.conf.readMode === "pagination") {
          this.root.style.overflow = "hidden";
        }
      },
      swipe: (direction) => {
        if (ADAPTER.conf.readMode === "continuous" || ADAPTER.conf.readMode === "horizontal") return;
        // if (direction === "L" || direction === "R") return; // Disable horizontal swiping
        this.oriented = (() => {
          switch (direction) {
            case "L": return ADAPTER.conf.reversePages ? "next" : "prev";
            case "R": return ADAPTER.conf.reversePages ? "prev" : "next";
            case "U": return "next";
            case "D": return "prev";
          }
        })();
        // if (conf.imgScale === 100) {
        // } else if (this.checkOverflow() && !this.tryPreventStep()) {
        //   this.stepNext(this.oriented);
        // }
        this.callbackOnWheel?.();
        this.stepNext(this.oriented);
        if (ADAPTER.conf.readMode === "pagination") {
          this.root.style.overflow = "";
        }
      },
      rotate: (_clockwise, _angle) => {
        // TODO: enable touch rotate
        // if (angle > 70) this.rotate(clockwise);
      }
    });
  }

  cherryPickCurrent(exclude: boolean) {
    EBUS.emit("add-cherry-pick-range", this.chapterIndex, this.currentIndex, !exclude, false);
    const withRange = ADAPTER.conf.readMode === "pagination" && ADAPTER.conf.paginationIMGCount > 1;
    const end = this.currentIndex + ADAPTER.conf.paginationIMGCount - 1;
    if (withRange) {
      EBUS.emit("add-cherry-pick-range", this.chapterIndex, end, !exclude, true);
    }
    const message = `${exclude ? "Excluded" : "Selected"} Image${withRange ? "s" : ""} no.${this.currentIndex + 1}${withRange ? "-" + (end + 1) : ""}`;
    EBUS.emit("notify-message", "info", message, 1000);
  }

  rotate(clockwise: boolean) {
    const cls = ["bifm-rotate-90", "bifm-rotate-180", "bifm-rotate-270", ""];
    if (!clockwise) cls.reverse();
    let idx = cls.findIndex((c) => this.root.classList.contains(c));
    if (idx === -1) {
      idx = clockwise ? 3 : 0;
    } else {
      this.root.classList.remove(cls[idx]);
    }
    const add = (idx + 1) % 4;
    if (cls[add] !== "") this.root.classList.add(cls[add]);
  }

  scrollStop() {
    this.scrollerY.stop();
    this.scrollerX.stop();
  }

  hidden(event?: MouseEvent) {
    if (event && event.target && (event.target as HTMLElement).tagName === "SPAN") return;
    this.visible = false;
    EBUS.emit("bifm-on-hidden");
    this.html.fullViewGrid.focus();
    this.detachMedia();
    this.root.classList.add("big-img-frame-collapse");
    this.renderingElements.forEach(elem => elem.innerHTML = "");
    this.renderingElements = [];
    this.intersectingIndexLock = false;
  }

  show(imf: IMGFetcher) {
    this.visible = true;
    this.currentIndex = imf.index;
    this.intersectingIndexLock = true;
    this.root.classList.remove("big-img-frame-collapse");
    this.root.focus();
    this.debouncer.addEvent("TOGGLE-CHILDREN-D", () => (imf.chapterIndex === this.chapterIndex) && this.setNow(imf), 100);
    EBUS.emit("bifm-on-show");
  }

  setNow(imf: IMGFetcher) {
    this.currentIndex = imf.index;
    this.pageNumInChapter[this.chapterIndex] = imf.index;
    if (this.visible) {
      this.jumpTo(imf.index);
    }
    EBUS.emit("ifq-do", imf.index, imf, this.oriented ?? "next");
    this.lastMouse = undefined;
    this.currLoadingState.clear();
    this.flushLoadingHelper();
  }

  append(nodes: IMGFetcher[]) {
    if (ADAPTER.conf.readMode === "pagination") return;
    const elements = [];
    const scrollWidth = this.root.scrollWidth;
    for (const node of nodes) {
      const div = document.createElement("div");
      div.style.aspectRatio = node.ratio().toString();
      div.setAttribute("d-index", node.index.toString());
      elements.push(div);
      this.observer.observe(div);
    }
    const reverse = ADAPTER.conf.readMode !== "continuous" && ADAPTER.conf.reversePages;
    if (this.container.childElementCount === 0) {
      const paddingRatio = window.innerWidth / window.innerHeight;
      const start = document.createElement("div");
      start.style.aspectRatio = paddingRatio.toString();
      start.setAttribute("d-index", "-1");
      elements.unshift(start);
      const end = document.createElement("div");
      end.style.aspectRatio = paddingRatio.toString();
      end.setAttribute("d-index", "-1");
      elements.push(end);
    } else {
      elements.push((reverse ? this.container.firstElementChild : this.container.lastElementChild) as HTMLElement);
    }
    if (reverse) {
      elements.reverse();
      this.container.prepend(...elements);
      this.root.scrollLeft = this.root.scrollLeft + this.root.scrollWidth - scrollWidth;
    } else {
      this.container.append(...elements);
    }
  }

  changeLayout() {
    this.detachMedia();
    this.resetScaleBigImages(true);
    switch (ADAPTER.conf.readMode) {
      case "continuous":
        this.container.classList.remove("bifm-container-hori", "bifm-container-vert", "bifm-container-page");
        this.container.classList.add("bifm-container-vert");
        break;
      case "pagination":
        this.container.classList.remove("bifm-container-hori", "bifm-container-vert", "bifm-container-page");
        this.container.classList.add("bifm-container-page");
        break;
      case "horizontal":
        this.container.classList.remove("bifm-container-hori", "bifm-container-vert", "bifm-container-page");
        this.container.classList.add("bifm-container-hori");
        break;
    }
    this.container.innerHTML = "";
    this.intersectingElements = [];
    this.renderingElements = [];
    const queue = this.getChapter(this.chapterIndex).filteredQueue;
    this.append(queue);
    this.jumpTo(this.currentIndex);
  }

  jumpTo(index: number) {
    switch (ADAPTER.conf.readMode) {
      case "pagination": {
        const showing = this.setElements();
        if (this.container.offsetWidth > this.root.offsetWidth) {
          if (ADAPTER.conf.reversePages) {
            this.root.scrollLeft = this.container.offsetWidth - this.root.offsetWidth;
          } else {
            this.root.scrollLeft = 0;
          }
        }
        this.root.scrollTop = 0;
        if (showing[0].firstElementChild) {
          this.tryPlayVideo(showing[0].firstElementChild as HTMLElement);
        }
        break;
      }
      case "horizontal": {
        const element = this.container.querySelector<HTMLElement>(`div[d-index="${index}"]`);
        if (!element) return;
        if (ADAPTER.conf.reversePages) {
          this.root.scrollLeft = element.offsetLeft - this.root.offsetWidth + element.offsetWidth;
        } else {
          this.root.scrollLeft = element.offsetLeft;
        }
        this.syncCurrentFromViewport();
        break;
      }
      case "continuous": {
        const element = this.container.querySelector<HTMLElement>(`div[d-index="${index}"]`);
        if (!element) return;
        const rootH = this.root.offsetHeight;
        const height = element.offsetHeight;
        let marginT = index === 0 ? 0 : Math.floor((rootH - height) / 2);
        marginT = Math.max(0, marginT);
        this.root.scrollTop = element.offsetTop - marginT;
        this.syncCurrentFromViewport();
        break;
      }
    }
  }

  stepNext(oriented: Oriented, fixStep: number = 0, current?: number) {
    this.oriented = oriented;
    let index = current || this.currentIndex;
    if (index === undefined || isNaN(index)) return;
    const queue = this.getChapter(this.chapterIndex)?.filteredQueue;
    if (!queue || queue.length === 0) return;
    index = oriented === "next" ? index + ADAPTER.conf.paginationIMGCount : index - ADAPTER.conf.paginationIMGCount;
    if (ADAPTER.conf.paginationIMGCount > 1) {
      index += fixStep;
    }
    // current === -1 and oriented === "prev", this called by kayboard event "step-to-last-image", so reset index to last
    if (index < -ADAPTER.conf.paginationIMGCount) {
      index = queue.length - 1;
    } else {
      index = Math.max(0, index);
    }
    if (!queue[index]) return
    this.resetPreventStep();
    this.setNow(queue[index]);
  }

  checkCurrent() {
    if (this.syncCurrentFromViewport()) return;

    const rootRect = this.root.getBoundingClientRect();
    const isCenter: (rect: DOMRect, rootRect: DOMRect) => boolean = (() => {
      if (ADAPTER.conf.readMode === "continuous") {
        return (rect, rootRect) => rect.top <= (rootRect.height / 2) && rect.bottom >= (rootRect.height / 2);
      } else {
        return (rect, rootRect) => rect.left <= (rootRect.width / 2) && rect.right >= (rootRect.width / 2);
      }
    })();
    for (const element of this.intersectingElements) {
      // check element middle
      const rect = element.getBoundingClientRect();
      if (isCenter(rect, rootRect)) {
        const imf = this.getIMF(element);
        if (imf === null) continue;
        this.setCurrentFromElement(element, imf);
        break;
      }
    }
  }

  syncCurrentFromViewport(): boolean {
    if (ADAPTER.conf.readMode === "pagination") return false;
    const rootRect = this.root.getBoundingClientRect();
    const axis = this.viewportAxis();
    const root = viewportPosition(rootRect, axis);
    let nearest: { element: HTMLElement, distance: number } | undefined;

    for (const element of Array.from(this.container.children) as HTMLElement[]) {
      const index = parseIndex(element);
      if (index < 0) continue;
      const rect = element.getBoundingClientRect();
      const elementPos = viewportPosition(rect, axis);
      if (!isVisibleInViewport(root, elementPos)) continue;
      if (this.trySetCenteredElement(element, elementPos, root.center)) return true;
      nearest = nearestViewportElement(nearest, element, elementPos, root.center);
    }

    return this.trySetNearestElement(nearest);
  }

  syncCurrentFromViewportThrottled(timeout: number = 80) {
    const now = Date.now();
    if (now - this.lastViewportSyncAt < timeout) return;
    this.lastViewportSyncAt = now;
    this.syncCurrentFromViewport();
  }

  private trySetCenteredElement(element: HTMLElement, position: ViewportPosition, center: number): boolean {
    if (position.start > center || position.end < center) return false;
    const imf = this.getIMF(element);
    if (imf === null) return false;
    this.setCurrentFromElement(element, imf);
    return true;
  }

  private trySetNearestElement(nearest?: { element: HTMLElement }): boolean {
    if (!nearest) return false;
    const imf = this.getIMF(nearest.element);
    if (imf === null) return false;
    this.setCurrentFromElement(nearest.element, imf);
    return true;
  }

  private viewportAxis(): ViewportAxis {
    return ADAPTER.conf.readMode === "horizontal" ? "x" : "y";
  }

  private setCurrentFromElement(element: HTMLElement, imf: IMGFetcher) {
    if (!this.renderingElements.includes(element)) {
      this.renderingElements.push(element);
    }
    if (element.childElementCount === 0) {
      element.appendChild(this.newMediaNode(imf));
    }
    if (imf.index !== this.currentIndex) {
      this.currentIndex = imf.index;
      this.pageNumInChapter[this.chapterIndex] = imf.index;
      EBUS.emit("ifq-do", imf.index, imf, this.oriented);
    }
    if (element.firstElementChild) {
      this.tryPlayVideo(element.firstElementChild as HTMLElement);
    }
  }

  // limit scrollTop or scrollLeft
  onScroll(_event: Event) {
    // console.log("scrolling, ", evt);
    switch (ADAPTER.conf.readMode) {
      case "continuous": {
        const [first, last] = [
          this.container.children.item(1) as HTMLElement,
          this.container.children.item(this.container.children.length - 2) as HTMLElement,
        ];
        let offsetTop = first.offsetTop ?? 0;
        if (this.root.scrollTop < offsetTop - 3) {
          this.root.scrollTop = offsetTop - 2;
        } else {
          offsetTop = last ? last.offsetTop + last.offsetHeight - this.root.offsetHeight : this.root.scrollHeight;
          if (this.root.scrollTop > offsetTop + 3) {
            this.root.scrollTop = offsetTop + 2;
          }
        }
        break;
      }
      case "pagination": {
        // const { showing } = this.getElements();
        // const [first, last] = [showing[0] ?? null, showing[showing.length - 1] ?? null];
        // const width = last.offsetLeft + last.offsetWidth - first.offsetLeft;
        // let offsetLeft = first?.offsetLeft ?? 0;
        // const maxLeft = offsetLeft + Math.max(width - this.root.offsetWidth, 0);
        // const minLeft = offsetLeft + Math.min(width - this.root.offsetWidth, 0);
        // if (this.root.scrollLeft > maxLeft) {
        //   this.root.scrollLeft = maxLeft;
        // } else if (this.root.scrollLeft < minLeft) {
        //   this.root.scrollLeft = minLeft;
        // }
        break;
      }
      case "horizontal": {
        const [first, last] = [
          this.container.children.item(1) as HTMLElement,
          this.container.children.item(this.container.children.length - 2) as HTMLElement,
        ];
        let offsetLeft = first?.offsetLeft ?? 0;
        if (this.root.scrollLeft < offsetLeft - 3) {
          this.root.scrollLeft = offsetLeft - 2;
        } else {
          offsetLeft = last ? last.offsetLeft + last.offsetWidth - this.root.offsetWidth : this.root.scrollWidth;
          if (this.root.scrollLeft > offsetLeft + 3) {
            this.root.scrollLeft = offsetLeft + 2;
          }
        }
        break;
      }
    }
    if (ADAPTER.conf.readMode !== "pagination") {
      this.syncCurrentFromViewportThrottled();
      this.debouncer.addEvent("bifm-on-wheel", () => this.checkCurrent(), 69);
    }
  }

  onWheel(event: WheelEvent, noPrevent?: boolean, customScrolling?: boolean, noCallback?: boolean, originEvent?: Event): Promise<void> {
    const preventDefault = () => {
      event.preventDefault();
      originEvent?.preventDefault();
    }
    if (!noCallback) this.callbackOnWheel?.();
    if (event.buttons === 2) {
      preventDefault();
      this.scaleBigImages(event.deltaY > 0 ? -1 : 1, 5);
      return Promise.resolve();
    }
    const withShift = originEvent instanceof WheelEvent && originEvent.shiftKey;
    const smartScrolling = !withShift && ADAPTER.conf.smartScrolling;
    switch (ADAPTER.conf.readMode) {
      case "pagination":
        this.handlePaginationWheel(event, withShift, smartScrolling, customScrolling, noPrevent, preventDefault);
        break;
      case "horizontal":
        return this.handleHorizontalWheel(event, smartScrolling, customScrolling, preventDefault);
      case "continuous":
        return this.handleContinuousWheel(event, customScrolling);
    }
    return Promise.resolve();
  }

  private handlePaginationWheel(
    event: WheelEvent,
    withShift: boolean,
    smartScrolling: boolean,
    customScrolling: boolean | undefined,
    noPrevent: boolean | undefined,
    preventDefault: () => void,
  ) {
    const over = this.checkOverflow();
    const direction = wheelDirection(event.deltaY, withShift);
    this.oriented = direction.o;
    const [$ori, $neg] = ADAPTER.conf.reversePages ? [direction.neg, direction.o] : [direction.o, direction.neg];

    if (this.isRotated()) {
      this.stepNext(this.oriented);
      return;
    }
    if (this.tryStepAtPaginationBoundary(over, direction.o, direction.neg, $ori, $neg, noPrevent, preventDefault)) return;
    this.scrollInsidePagination(event, over, direction.o, $ori, customScrolling, smartScrolling);
  }

  private async handleHorizontalWheel(
    event: WheelEvent,
    smartScrolling: boolean,
    customScrolling: boolean | undefined,
    preventDefault: () => void,
  ): Promise<void> {
    if (!customScrolling && !smartScrolling) return Promise.resolve();
    preventDefault();
    return this.scrollerX
      .scroll(event.deltaY * (ADAPTER.conf.reversePages ? -1 : 1), ADAPTER.conf.scrollingSpeed)
      .then(() => { this.syncCurrentFromViewport(); });
  }

  private async handleContinuousWheel(event: WheelEvent, customScrolling?: boolean): Promise<void> {
    if (!customScrolling) return Promise.resolve();
    return this.scrollerY
      .scroll(event.deltaY, ADAPTER.conf.scrollingSpeed)
      .then(() => { this.syncCurrentFromViewport(); });
  }

  private isRotated(): boolean {
    return this.root.classList.contains("bifm-rotate-90") || this.root.classList.contains("bifm-rotate-270");
  }

  private tryStepAtPaginationBoundary(
    over: { "prev": { overX: number, overY: number }, "next": { overX: number, overY: number } },
    o: Oriented,
    neg: Oriented,
    $ori: Oriented,
    $neg: Oriented,
    noPrevent: boolean | undefined,
    preventDefault: () => void,
  ): boolean {
    if (over[o].overY - 1 > 0 || over[$ori].overX - 1 > 0) return false;
    preventDefault();
    if (!noPrevent && (over[neg].overY > 0 || over[$neg].overX > 0) && this.tryPreventStep()) return true;
    this.stepNext(o);
    return true;
  }

  private scrollInsidePagination(
    event: WheelEvent,
    over: { "prev": { overX: number, overY: number }, "next": { overX: number, overY: number } },
    o: Oriented,
    $ori: Oriented,
    customScrolling: boolean | undefined,
    smartScrolling: boolean,
  ) {
    let fix = o === "next" ? 1 : -1;
    const step = Math.abs(Math.ceil(event.deltaY / 4));
    if (customScrolling && over[o].overY > 0) {
      this.scrollerY.scroll(Math.min(over[o].overY, Math.abs(event.deltaY * 3)) * fix, step);
    }
    if (customScrolling || smartScrolling) {
      fix = fix * (ADAPTER.conf.reversePages ? -1 : 1);
      if (over[o].overY - 1 <= 0 && over[$ori].overX > 0) {
        this.scrollerX.scroll(Math.min(over[$ori].overX, Math.abs(event.deltaY * 3)) * fix, step);
      }
    }
  }

  resetPreventStep(fin?: boolean) {
    this.preventStep.ani?.cancel();
    this.preventStep.ele?.remove();
    this.preventStep = { currentPreventFinished: fin ?? false };
  }

  // prevent scroll to next page while mouse scrolling;
  tryPreventStep(): boolean {
    if (ADAPTER.conf.preventScrollPageTime === 0) return false;
    if (this.preventStep.currentPreventFinished) {
      this.resetPreventStep();
      return false;
    } else {
      if (!this.preventStep.ele) {
        const lockEle = document.createElement("div");
        lockEle.style.width = "100vw";
        lockEle.style.position = "fixed";
        lockEle.style.display = "flex";
        lockEle.style.justifyContent = "center";
        lockEle.style.bottom = "0px";
        lockEle.innerHTML = `<div style="width: 30vw;height: 0.1rem;background-color: #1b00ff59;text-align: center;font-size: 0.8rem;position: relative;font-weight: 800;color: gray;border-radius: 7px;border: 1px solid #510000;"><span style="position: absolute;bottom: -3px;"></span></div>`;
        this.root.appendChild(lockEle);
        this.preventStep.ele = lockEle;
        // prevent time < 0 means prevent paging forever
        if (ADAPTER.conf.preventScrollPageTime > 0) {
          const ani = lockEle.children[0].animate([{ width: "30vw" }, { width: "0vw" }], { duration: ADAPTER.conf.preventScrollPageTime });
          ani.onfinish = () => this.preventStep.ele && this.resetPreventStep(true);
          this.preventStep.ani = ani;
        }
        this.preventStep.currentPreventFinished = false;
      }
      return true;
    }
  }

  checkOverflow(): { "prev": { overX: number, overY: number }, "next": { overX: number, overY: number }, elements: HTMLElement[] } {
    const showing = Array.from(this.container.querySelectorAll<HTMLElement>("div:not(.bifm-node-hide)"));
    if (showing.length === 0) return { "prev": { overX: 0, overY: 0 }, "next": { overX: 0, overY: 0 }, elements: [] };
    const leftFix = this.root.getBoundingClientRect().left; // scrollbar margin
    const rectL = showing[0].getBoundingClientRect();
    const rectR = showing[showing.length - 1].getBoundingClientRect();
    return {
      "prev": {
        overX: Math.round(rectL.left) * -1 + leftFix,
        overY: Math.round(rectL.top) * -1,
      },
      "next": {
        overX: Math.round(rectR.right) - this.root.offsetWidth,
        overY: Math.round(rectL.bottom) - this.root.offsetHeight,
      },
      elements: showing,
    }
  }

  restoreScrollTop(imgNode: HTMLElement, distance: number) {
    this.root.scrollTop = this.getRealOffsetTop(imgNode) - distance;
  }

  getRealOffsetTop(imgNode: HTMLElement) {
    return imgNode.offsetTop;
  }

  private isAboveOrBelowPageZone(event: MouseEvent): boolean {
    const zones = this.html.root.querySelectorAll<HTMLElement>(".img-land-left, .img-land-right");
    return Array.from(zones).some(zone => {
      const bounds = zone.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return false;
      // The return bands span the full viewport width, including above/below play.
      return event.clientY < bounds.top || event.clientY > bounds.bottom;
    });
  }

  private isVideoPreviewReturnArea(img: HTMLImageElement, event: MouseEvent): boolean {
    if (this.isAboveOrBelowPageZone(event)) return true;
    if (!img.naturalWidth || !img.naturalHeight) return true;
    // Include letterboxing introduced by object-fit: contain.
    const bounds = img.getBoundingClientRect();
    const scale = Math.min(bounds.width / img.naturalWidth, bounds.height / img.naturalHeight);
    const width = img.naturalWidth * scale;
    const height = img.naturalHeight * scale;
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    return x < (bounds.width - width) / 2 || x > (bounds.width + width) / 2
      || y < (bounds.height - height) / 2 || y > (bounds.height + height) / 2;
  }

  newMediaNode(imf: IMGFetcher): MediaElement {
    if (imf.contentType?.startsWith("video")) {
      const vid = document.createElement("video");
      vid.classList.add("bifm-img");
      vid.classList.add("bifm-vid");
      vid.draggable = ADAPTER.conf.dragImageOut;
      // vid.preload = "none";
      vid.onloadeddata = () => {
        if (this.visible && imf.index === this.currentIndex) {
          this.tryPlayVideo(vid);
        }
      };
      vid.src = imf.node.blobSrc!;
      return vid;
    } else if (imf.contentType?.startsWith("ugoira")) {
      const ugoiraElem = document.createElement("ugoira-element") as HTMLUgoiraElement;
      ugoiraElem.classList.add("bifm-img");

      // set frames
      const data = imf.data as SubData
      const meta = data.extra as { file: string, delay: number }[];
      const frames = [];
      for (let i = 1; i < data.list.length; i++) { // i = 1, because 0 is frames.txt
        const frame = data.list[i];
        frames.push({ name: frame.name, delay: meta[i - 1].delay, mimeType: frame.contentType, data: frame.data });
      }
      ugoiraElem.frames = frames;

      return ugoiraElem;
    } else {
      const img = document.createElement("img");
      if (imf.node.openEmbeddedMedia) {
        img.classList.add("bifm-embedded-video");
        img.style.cursor = "default";
        const updateCursor = (event: MouseEvent) => {
          img.style.cursor = this.isVideoPreviewReturnArea(img, event) ? "default" : "pointer";
        };
        img.addEventListener("mouseenter", updateCursor);
        img.addEventListener("mousemove", updateCursor);
        img.tabIndex = 0;
        img.setAttribute("role", "button");
        img.setAttribute("aria-label", "Play embedded video");
        img.addEventListener("mousedown", event => event.stopPropagation());
        img.addEventListener("mouseup", event => event.stopPropagation());
        img.addEventListener("click", event => {
          event.preventDefault(); event.stopPropagation();
          if (this.isVideoPreviewReturnArea(img, event)) {
            this.hidden(event);
            return;
          }
          imf.node.openEmbeddedMedia!();
        });
        img.addEventListener("keydown", event => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault(); event.stopPropagation();
          imf.node.openEmbeddedMedia!();
        });
      }
      // img.decoding = "auto";
      img.loading = "eager";
      img.classList.add("bifm-img");
      // img.draggable = !(conf.magnifier && conf.readMode !== "continuous");
      img.draggable = ADAPTER.conf.dragImageOut;
      if (imf.node.openEmbeddedMedia) {
        img.src = imf.node.thumbnailSrc;
      } else if (imf.stage === FetchState.DONE) {
        img.src = imf.node.blobSrc!;
      } else if (imf.node.thumbnailSrc) {
        img.src = imf.node.thumbnailSrc;
      } else { // maybe delaySRC
        img.src = DEFAULT_THUMBNAIL;
      }
      return img;
    }
  }

  // if element is not HTMLVideoElement, video controller will pause(detach) the last one which is HTMLVideoElement;
  tryPlayVideo(element: HTMLElement) {
    if (!this.visible || this.activeMedia === element) return;
    this.detachMedia();
    this.activeMedia = element;
    const restoreReaderFocus = () => { if (this.visible) focusReaderSurface(this.root); };
    if (element instanceof HTMLImageElement && element.src.startsWith("blob:")) {
      this.animationController = new AnimationControl(element, this.html.root, restoreReaderFocus);
      void this.animationController.init();
    }
    if (element instanceof HTMLVideoElement) {
      if (!this.vidController) {
        this.vidController = new VideoControl(this.html.root, restoreReaderFocus);
      }
      this.vidController.attach(element);
    }
  }

  private detachMedia() {
    this.animationController?.destroy();
    this.animationController = undefined;
    this.vidController?.detach();
    this.activeMedia = undefined;
  }

  mediaKind(): MediaKind {
    if (!this.visible || !this.activeMedia?.isConnected) return undefined;
    if (this.activeMedia instanceof HTMLVideoElement) return "video";
    return this.animationController?.ready ? "animation" : undefined;
  }

  mediaAction(action: AppEventIDInAnimation) {
    if (this.mediaKind() === "video") this.vidController?.action(action);
    else if (this.mediaKind() === "animation") this.animationController?.action(action);
  }

  /**
   * @param fix: 1 or -1, means scale up or down
   * @param rate: step of scale, eg: current scale is 80, rate is 10, then new scale is 90
   * @param specifiedPercent: directly set width percent 
   * @param syncConf: sync to config, default = true 
   */
  scaleBigImages(fix: 1 | -1, rate: number, specifiedPercent?: number, syncConf?: boolean): number {
    let oldPercent = ADAPTER.conf.imgScale;
    let newPercent = specifiedPercent ?? (oldPercent + (rate * fix));
    switch (ADAPTER.conf.readMode) {
      case "pagination": {
        const rule = queryCSSRules(this.html.styleSheet, ".bifm-container-page");
        newPercent = Math.max(newPercent, 100);
        newPercent = Math.min(newPercent, 300);
        if (rule) rule.style.height = `${newPercent}%`;
        if (ADAPTER.conf.paginationIMGCount === 1) {
          const imgRule = queryCSSRules(this.html.styleSheet, ".bifm-container-page .bifm-img");
          if (imgRule) {
            imgRule.style.maxWidth = newPercent > 100 ? "" : "100%";
          }
        }
        // this.root.scrollLeft = scrollLeft * (newPercent / oldPercent);
        // this.jumpTo(this.currentIndex);
      }
        break;
      case "horizontal": {
        const scrollLeft = this.root.scrollLeft;
        const rule = queryCSSRules(this.html.styleSheet, ".bifm-container-hori");
        newPercent = Math.max(newPercent, 80);
        newPercent = Math.min(newPercent, 300);
        if (rule) rule.style.height = `${newPercent}%`;
        this.root.scrollLeft = scrollLeft * (newPercent / oldPercent);
      }
        break;
      case "continuous": {
        const scrollTop = this.root.scrollTop;
        const rule = queryCSSRules(this.html.styleSheet, ".bifm-container-vert");
        newPercent = Math.max(newPercent, 20);
        newPercent = Math.min(newPercent, 100);
        if (rule) rule.style.width = `${newPercent}%`;
        this.root.scrollTop = scrollTop * (newPercent / oldPercent);
      }
        break;
    }
    if (syncConf ?? true) {
      ADAPTER.conf.imgScale = newPercent;
      saveConf({ imgScale: newPercent }, ADAPTER.matcher!.name);
    }
    q("#scaleInput", this.html.pageHelper).textContent = `${newPercent}`;
    return newPercent;
  }

  resetScaleBigImages(syncConf: boolean) {
    const percent = (ADAPTER.conf.readMode !== "continuous" || IS_MOBILE) ? 100 : ADAPTER.conf.defaultImgScaleModeC;
    this.scaleBigImages(1, 0, percent, syncConf);
  }

  flushLoadingHelper() {
    if (this.currLoadingState.size === 0) {
      this.loadingHelper.style.display = "none";
    } else {
      if (this.loadingHelper.style.display === "none") {
        this.loadingHelper.style.display = "inline-block";
      }
      const ret = Array.from(this.currLoadingState).map(([k, v]) => `[P-${k + 1}: ${v}%]`);
      if (ADAPTER.conf.reversePages) ret.reverse();
      this.loadingHelper.textContent = `Loading ${ret.join(",")}`;
    }
  }

  getPageNumber() {
    return this.pageNumInChapter[this.chapterIndex] ?? 0;
  }

  /**
  * This method will only be called when readmode is pagination
  */
  setElements() {
    let elements = Array.from(this.container.childNodes) as HTMLElement[];
    const imgCount = ADAPTER.conf.paginationIMGCount * 3;
    if (elements.length > imgCount) {
      const removed = elements.splice(imgCount);
      removed.forEach(elem => elem.remove());
    } else {
      while (elements.length < imgCount) {
        const div = document.createElement("div");
        elements.push(div);
      }
    }
    const queue = this.getChapter(this.chapterIndex).filteredQueue;
    let [start, end] = [this.currentIndex - ADAPTER.conf.paginationIMGCount, this.currentIndex + ADAPTER.conf.paginationIMGCount * 2 - 1];
    [start, end] = [Math.max(start, 0), Math.min(end, queue.length - 1)];

    const withIndex = elements.map(elem => ({ index: parseIndex(elem), elem })).sort((a, b) => a.index - b.index);
    const findOrSetIndex = (index: number): [HTMLElement | null, boolean] => {
      let found = withIndex.findIndex(i => (i.index === index));
      if (found > -1) return [withIndex.splice(found, 1)[0].elem, false];
      found = withIndex.findIndex(i => (i.index < start || i.index > end));
      if (found === -1) return [null, false];
      const element = withIndex.splice(found, 1)[0];
      element.elem.setAttribute("d-index", index.toString());
      return [element.elem, true];
    };
    elements = [];
    const ret = [];
    for (let i = start; i <= end; i++) {
      const [elem, reused] = findOrSetIndex(i);
      if (!elem) throw new Error(`BIFM.setElements cannot found element by index:[${i}], or found empty element`);
      const showing = i >= this.currentIndex && i < this.currentIndex + ADAPTER.conf.paginationIMGCount;
      elem.inert = !showing;
      elements.push(elem);
      if (showing) {
        elem.classList.remove("bifm-node-hide")
        ret.push(elem);
      } else {
        elem.classList.add("bifm-node-hide")
      }
      if (reused || elem.childElementCount === 0) {
        elem.style.aspectRatio = "";
        elem.innerHTML = "";
        elem.appendChild(this.newMediaNode(queue[i]));
      }
    }
    if (ADAPTER.conf.reversePages) elements.reverse();
    this.renderingElements = [...elements];
    const remain = withIndex.map(i => {
      i.elem.setAttribute("d-index", "-1");
      i.elem.inert = true;
      i.elem.innerHTML = "";
      i.elem.classList.add("bifm-node-hide")
      return i.elem;
    });
    elements.push(...remain);
    this.container.append(...elements);
    return ret;
  }

}

// 自动翻页
class AutoPage {
  bifm: BigImageFrameManager;
  status: 'stop' | 'running';
  button: HTMLElement;
  lockVer: number;
  constructor(BIFM: BigImageFrameManager, button: HTMLElement) {
    this.bifm = BIFM;
    this.status = "stop";
    this.button = button;
    this.lockVer = 0;
    this.bifm.callbackOnWheel = () => {
      if (this.status === "running") {
        this.stop();
        this.start(this.lockVer);
      }
    };
    EBUS.subscribe("bifm-on-hidden", () => this.stop());
    EBUS.subscribe("bifm-on-show", () => ADAPTER.conf.autoPlay && this.start(this.lockVer));
    EBUS.subscribe("toggle-auto-play", () => {
      if (this.status === "stop") {
        this.start(this.lockVer);
      } else {
        this.stop();
      }
    });
    this.initPlayButton();
  }

  initPlayButton() {
    this.button.addEventListener("click", () => {
      if (this.status === "stop") {
        this.start(this.lockVer);
      } else {
        this.stop();
      }
    });
  }

  async start(lockVer: number) {
    this.status = "running";
    this.button.setAttribute("data-status", "playing");
    const displayTexts = this.button.getAttribute("data-display-texts")!.split(",");
    (this.button.firstElementChild as HTMLSpanElement).innerText = displayTexts[1];
    if (!this.bifm.visible) {
      const queue = this.bifm.getChapter(this.bifm.chapterIndex).filteredQueue;
      if (queue.length === 0) return;
      this.bifm.show(queue[this.bifm.currentIndex]);
    }
    const progress = q("#auto-page-progress", this.button);
    const interval = () => ADAPTER.conf.readMode === "pagination" ? ADAPTER.conf.autoPageSpeed : 1;
    while (true) {
      await sleep(10); // need to wait 10ms for animation style changed
      progress.style.animation = `${interval() * 1000}ms linear main-progress`;
      await sleep(interval() * 1000);
      if (this.lockVer !== lockVer) {
        return;
      }
      progress.style.animation = ``;
      // this.stop has been called
      if (this.status !== "running") {
        break;
      }

      // if (this.bifm.elements.curr.length === 0) break;
      // check boundary
      const queue = this.bifm.getChapter(this.bifm.chapterIndex).filteredQueue;
      if (this.bifm.currentIndex < 0 || this.bifm.currentIndex >= queue.length) break;

      if (ADAPTER.conf.readMode === "pagination") {
        const curr = this.bifm.container.querySelector<HTMLElement>(`div[d-index="${this.bifm.currentIndex}"]`)?.firstElementChild;
        if (curr instanceof HTMLVideoElement) {
          let resolve: () => void;
          const promise = new Promise<void>(r => resolve = r);
          curr.addEventListener("timeupdate", () => {
            if (curr.currentTime >= curr.duration - 1) sleep(1000).then(resolve);
          });
          await promise;
        }
      }
      const deltaY = this.bifm.root.offsetHeight / 2;
      this.bifm.onWheel(new WheelEvent("wheel", { deltaY: deltaY }), true, true, true);
    }
    this.stop();
  }

  stop() {
    this.status = "stop";
    this.button.setAttribute("data-status", "paused");
    const progress = q("#auto-page-progress", this.button);
    progress.style.animation = ``;
    this.lockVer += 1;
    const displayTexts = this.button.getAttribute("data-display-texts")!.split(",");
    (this.button.firstElementChild as HTMLSpanElement).innerText = displayTexts[0];
    this.bifm.scrollStop();
  }
}

function parseIndex(ele: HTMLElement): number {
  if (!ele) return -1;
  const d = ele.getAttribute("d-index") || "";
  const i = parseInt(d);
  return isNaN(i) ? -1 : i;
}

function isVisibleInViewport(root: ViewportPosition, element: ViewportPosition): boolean {
  return element.end >= root.start && element.start <= root.end;
}

function nearestViewportElement(
  nearest: { element: HTMLElement, distance: number } | undefined,
  element: HTMLElement,
  position: ViewportPosition,
  center: number,
): { element: HTMLElement, distance: number } {
  const elementCenter = position.start + (position.end - position.start) / 2;
  const distance = Math.abs(elementCenter - center);
  if (!nearest || distance < nearest.distance) return { element, distance };
  return nearest;
}

function viewportPosition(rect: DOMRect, axis: ViewportAxis): ViewportPosition {
  if (axis === "x") {
    return {
      center: rect.left + rect.width / 2,
      end: rect.right,
      start: rect.left,
    };
  }
  return {
    center: rect.top + rect.height / 2,
    end: rect.bottom,
    start: rect.top,
  };
}

function wheelDirection(deltaY: number, withShift: boolean): { o: Oriented, neg: Oriented } {
  if (withShift && ADAPTER.conf.reversePages) deltaY = deltaY * -1;
  const [o, neg]: [Oriented, Oriented] = deltaY > 0 ? ["next", "prev"] : ["prev", "next"];
  return { o, neg };
}

function stickyMouse(element: HTMLElement, event: MouseEvent, lastMouse: { x: number, y: number }, elementsWidth?: number) {
  let [distanceY, distanceX] = [event.clientY - lastMouse.y, event.clientX - lastMouse.x];
  [distanceY, distanceX] = [-distanceY, -distanceX];

  const overflowY = element.scrollHeight - element.offsetHeight;
  if (overflowY > 0) {
    const rateY = (ADAPTER.conf.readMode === "continuous") ? 1 : overflowY / (element.offsetHeight / 4) * 3;
    let scrollTop = element.scrollTop + distanceY * rateY;
    scrollTop = Math.max(scrollTop, 0);
    scrollTop = Math.min(scrollTop, overflowY);
    element.scrollTop = scrollTop;
  }
  const overflowX = (elementsWidth ?? element.scrollWidth) - element.offsetWidth;
  if (overflowX > 0) {
    const rateX = (ADAPTER.conf.readMode !== "pagination") ? 1 : overflowX / (element.offsetWidth / 4) * 3;
    let scrollLeft = element.scrollLeft + distanceX * rateX;
    // console.log(`overflow ${overflowX}, element.offsetWidth / 4: ${element.offsetWidth / 4}, rateX: ${rateX}, scrollLeft: ${scrollLeft}, distanceX: ${distanceX}`);
    element.scrollLeft = scrollLeft;
  }
}
