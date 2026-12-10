#set document(title: "Untitled Paper", author: "Author Name")
#set page(paper: "a4", margin: 2.5cm, numbering: "1")
#set text(font: ("New Computer Modern", "Noto Serif CJK SC"), size: 11pt)
#set heading(numbering: "1.1")

#align(center)[
  #text(size: 18pt, weight: "bold")[Paper Title]
  #v(0.5em)
  Author Name
]

= Abstract

Write your abstract here.

= Introduction <sec:intro>

As shown in @sec:method, Typst supports clean mathematical typesetting such as $E = m c^2$ and display equations:

$ integral_0^infinity e^(-x^2) d x = sqrt(pi) / 2 $ <eq:gaussian>

= Method <sec:method>

Describe your methodology here.
