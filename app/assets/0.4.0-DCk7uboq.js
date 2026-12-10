var e={version:1,id:`@preview/hei-synd-report:0.4.0`,names:{"page-title-report":{kind:`function`,params:[{name:`type`,named:!0,default:`none`,content:!0,role:`text`},{name:`doc`,named:!0,default:`(
    title    : none,
    abbr     : none,
    subtitle : none,
    url      : none,
    logos: (
      tp_topleft  : none,
      tp_topright : none,
      tp_main     : none,
      header      : none,
    ),
    authors: (
      (
        name        : none,
        abbr        : none,
        email       : none,
      ),
    ),
    school: (
      name            : none,
      url             : none,
      major           : none,
      major_url       : none,
      orientation     : none,
      orientation_url : none,
    ),
    course: (
      name     : none,
      url      : none,
      prof     : none,
      email    : none,
      class    : none,
      semester : none,
    ),
    keywords : ("Typst", "Template", "Report"),
    version  : "v0.1.0",
  )`},{name:`date`,named:!0,default:`datetime.today()`},{name:`display`,named:!0,default:`(
    gradient: false,
    titlepage: true,
  )`}],block:!0},report:{kind:`function`,params:[{name:`option`,named:!0,default:`(
    lang: "en",
    type: "draft"
  )`},{name:`doc`,named:!0,default:`(
    title    : none,
    abbr     : none,
    subtitle : none,
    url      : none,
    logos: (
      tp_top    : none,
      tp_bottom : none,
      tp_main   : none,
      header    : none,
    ),
    authors: (
      (
        name        : none,
        abbr        : none,
        email       : none,
        url         : none,
      ),
    ),
    school: (
      name        : none,
      major       : none,
      orientation : none,
      url         : none,
    ),
    course: (
      name     : none,
      url      : none,
      prof     : none,
      class    : none,
      semester : none,
    ),
    keywords : ("Typst", "Template", "Report"),
    version  : "v0.1.0",
  )`,part:`author`},{name:`date`,named:!0,default:`datetime.today()`,part:`date`},{name:`display`,named:!0,default:`(
    gradient: false,
    titlepage: true,
  )`},{name:`tableof`,named:!0,default:`(
    toc: true,
    tof: false,
    tot: false,
    tol: false,
    toe: false,
    maxdepth: 3,
  )`},{name:`fonts`,named:!0,default:`(
    text: "Libertinus Serif",
    mono: "DejaVu Sans Mono",
    math: "New Computer Modern Math",
  )`},{name:`body`,positional:!0,required:!0}],block:!0}},reexports:{"@preview/hei-synd-thesis:0.4.0":`*`}};export{e as default};