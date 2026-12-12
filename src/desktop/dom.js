function el(tag, cls = "", ...children) {
  const node = document.createElement(tag)
  node.className = cls
  node.append(...children)
  return node
}

export { el }
